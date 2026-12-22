// ============================================================================
// Lists stored settings that the current release refuses to run:
//  - widgets and alert conditions whose query is outside the allow-list
//  - alert webhooks that point to a private address
//
//   npm run check:stored
//   In the production image: node dist/scripts/checkStoredConfig.js
//
// Read-only. Prints ids and reasons, never a query or a URL. Exits 1 if it finds any.
// ============================================================================
import dotenv from 'dotenv';
if (!process.env.MONGO_URI) dotenv.config({ path: 'src/config/.env' });

import mongoose from 'mongoose';
import { AlertCondition, AlertDestination } from '../models/Alert';
import { ViewWidget } from '../models/View';
import { sanitizeMql } from '../utils/mqlGuard';
import { assertSafeUrl, guardedLookup } from '../utils/safeHttp';

const checkUrl = async (value: string): Promise<void> => {
  const { hostname } = assertSafeUrl(value);
  await new Promise<void>((resolve, reject) => {
    guardedLookup(hostname.replace(/^\[|\]$/g, ''), {}, (err: Error | null) => (err ? reject(err) : resolve()));
  });
};

const CHECKS: { label: string; model: mongoose.Model<any>; filter: object; field: string; check: (value: any) => unknown }[] = [
  { label: 'Widget', model: ViewWidget, filter: {}, field: 'query', check: sanitizeMql },
  { label: 'Alert condition', model: AlertCondition, filter: {}, field: 'query', check: sanitizeMql },
  {
    label: 'Alert destination', model: AlertDestination, filter: { 'config.webhookUrl': { $type: 'string', $ne: '' } },
    field: 'config.webhookUrl', check: checkUrl,
  },
];

export const checkStoredConfig = async (): Promise<number> => {
  let problems = 0;
  for (const { label, model, filter, field, check } of CHECKS) {
    let total = 0;
    for await (const doc of model.collection.find(filter, { projection: { ownerId: 1, [field]: 1 } })) {
      total++;
      try {
        await check(field.split('.').reduce((value: any, key) => value?.[key], doc));
      } catch (err: any) {
        problems++;
        console.log(`  ${label} ${doc._id} (owner ${doc.ownerId}): ${err.message}`);
      }
    }
    console.log(`${label}: ${total} checked`);
  }
  console.log(problems ? `${problems} will not run on this release.` : 'Nothing is affected.');
  return problems;
};

const main = async () => {
  if (!process.env.MONGO_URI) throw new Error('MONGO_URI is not set');
  await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
  process.exitCode = await checkStoredConfig() ? 1 : 0;
};

if (require.main === module) {
  main()
    .catch((err) => { console.error(err.message); process.exitCode = 1; })
    .finally(() => mongoose.disconnect());
}
