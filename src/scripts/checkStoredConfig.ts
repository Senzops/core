// ============================================================================
// Lists stored settings that the current release refuses to run:
//  - widgets and alert conditions whose query is outside the allow-list
//  - alert webhooks that point to a private address
// and the monitors that BLOCK_PRIVATE_MONITOR_TARGETS=true would stop.
//
//   npm run check:stored
//   In the production image: node dist/scripts/checkStoredConfig.js
//
// Read-only. Prints ids and reasons, never a query or a URL. Exits 1 if it finds any.
// ============================================================================
import dns from 'dns/promises';
import dotenv from 'dotenv';
if (!process.env.MONGO_URI) dotenv.config({ path: 'src/config/.env' });

import mongoose from 'mongoose';
import { AlertCondition, AlertDestination } from '../models/Alert';
import { DatabaseService } from '../models/Database';
import { Monitor } from '../models/Monitor';
import { QueueSource } from '../models/Queue';
import { ViewWidget } from '../models/View';
import { decrypt } from '../utils/crypto';
import { blocksPrivateTargets } from '../utils/customerConnections';
import { sanitizeMql } from '../utils/mqlGuard';
import { assertSafeUrl, guardedLookup, isPublicAddress } from '../utils/safeHttp';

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

/** The hosts in a URL. MongoDB and Kafka addresses can list several. */
const hostsOf = (address: string): string[] => address.replace(/^[a-z+]+:\/\//i, '').split(/[/?]/)[0].replace(/^.*@/, '')
  .split(',').map((host) => host.trim().replace(/:\d+$/, '').replace(/^\[|\]$/g, '')).filter(Boolean);

const addressesOf = async (host: string, isSrv: boolean): Promise<string[]> => {
  if (!isSrv) return (await dns.lookup(host, { all: true })).map(({ address }) => address);
  const records = await dns.resolveSrv(`_mongodb._tcp.${host}`);
  return (await Promise.all(records.map(({ name }) => addressesOf(name, false)))).flat();
};

const checkMonitored = async (addresses: string[]): Promise<void> => {
  for (const address of addresses) {
    for (const host of hostsOf(address)) {
      // The error of a failed lookup can contain parts of the stored URI
      const found = await addressesOf(host, /^mongodb\+srv:/i.test(address)).catch(() => { throw new Error('address not found'); });
      if (found.some((ip) => !isPublicAddress(ip))) throw new Error('points to a private address');
    }
  }
};

/** The error of JSON.parse contains the start of the text. */
const parseConfig = (text: string) => {
  try { return JSON.parse(text); } catch { throw new Error('settings are not readable'); }
};

const MONITORS: typeof CHECKS = [
  { label: 'Uptime monitor', model: Monitor, filter: {}, field: 'url', check: (url) => checkMonitored([url]) },
  { label: 'Database', model: DatabaseService, filter: {}, field: 'encryptedUri', check: (uri) => checkMonitored([decrypt(uri)]) },
  {
    label: 'Queue', model: QueueSource, filter: { mode: { $ne: 'collector' }, encryptedConfig: { $type: 'string' } }, field: 'encryptedConfig',
    check: (stored) => {
      const { uri, apiUrl, brokers } = parseConfig(decrypt(stored));
      return checkMonitored([uri, apiUrl, ...(brokers ?? [])].filter((address) => typeof address === 'string'));
    },
  },
];

const run = async (checks: typeof CHECKS): Promise<number> => {
  let problems = 0;
  for (const { label, model, filter, field, check } of checks) {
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
  return problems;
};

export const checkStoredConfig = async (): Promise<number> => {
  const problems = await run(CHECKS);
  console.log(problems ? `${problems} will not run on this release.` : 'Nothing is affected.');
  const monitors = await run(MONITORS);
  console.log(`${monitors} monitors have a private or unknown address. ${blocksPrivateTargets() ? 'They do not run.' : 'BLOCK_PRIVATE_MONITOR_TARGETS=true would stop those that are private.'}`);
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
