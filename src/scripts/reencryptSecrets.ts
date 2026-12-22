// ============================================================================
// Re-encrypts stored customer credentials under the current ENCRYPTION_KEY.
//
// Needed after setting ENCRYPTION_KEY on an install that ran without one (its
// data was encrypted with a key published in the source code), and after any
// key rotation (keep the old key in ENCRYPTION_KEY_PREVIOUS while this runs).
//
//   npm run rotate:encryption              report only, writes nothing
//   npm run rotate:encryption -- --apply   rewrite the values
//   In the production image: node dist/scripts/reencryptSecrets.js [--apply]
//
// Safe to repeat and to run while the service is up: each write only succeeds
// if the value is still the one that was read.
// ============================================================================
import dotenv from 'dotenv';
if (!process.env.MONGO_URI) dotenv.config({ path: 'src/config/.env' });

import mongoose from 'mongoose';
import { DatabaseService } from '../models/Database';
import { QueueSource } from '../models/Queue';
import { FirebaseService } from '../models/Firebase';
import { assertEncryptionConfigured, reencrypt } from '../utils/crypto';

const TARGETS = [
  { label: 'Database connections', model: DatabaseService, field: 'encryptedUri' },
  { label: 'Queue connections', model: QueueSource, field: 'encryptedConfig' },
  { label: 'Firebase service accounts', model: FirebaseService, field: 'encryptedServiceAccount' },
];

const main = async (): Promise<boolean> => {
  const apply = process.argv.includes('--apply');
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  if (!process.env.ENCRYPTION_KEY) throw new Error('ENCRYPTION_KEY is not set');
  assertEncryptionConfigured();

  await mongoose.connect(process.env.MONGO_URI);
  console.log(apply ? 'Applying changes' : 'Dry run: nothing will be written (pass --apply to write)');

  let complete = true;
  for (const { label, model, field } of TARGETS) {
    const collection = (model as mongoose.Model<any>).collection;
    const totals = { current: 0, outdated: 0, rewritten: 0, unreadable: 0 };

    for await (const doc of collection.find({ [field]: { $type: 'string' } }, { projection: { [field]: 1 } })) {
      let next: string | null;
      try {
        next = reencrypt(doc[field]);
      } catch {
        totals.unreadable++;
        console.error(`  ${label}: ${doc._id} cannot be decrypted with any configured key`);
        continue;
      }
      if (next === null) { totals.current++; continue; }

      totals.outdated++;
      if (apply) {
        const { modifiedCount } = await collection.updateOne({ _id: doc._id, [field]: doc[field] }, { $set: { [field]: next } });
        totals.rewritten += modifiedCount;
      }
    }

    console.log(`${label}: ${totals.current} up to date, ${totals.outdated} on an old key, ${totals.rewritten} rewritten, ${totals.unreadable} unreadable`);
    if (totals.unreadable > 0 || (apply && totals.rewritten < totals.outdated)) complete = false;
  }
  if (!complete) console.error('Some values were not migrated. Fix the cause and run this again.');
  return complete;
};

main()
  .then((complete) => { process.exitCode = complete ? 0 : 1; })
  .catch((err) => { console.error(err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
