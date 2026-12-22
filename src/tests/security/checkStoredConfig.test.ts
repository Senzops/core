import './setup';
import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { checkStoredConfig } from '../../scripts/checkStoredConfig';
import { AlertCondition, AlertDestination } from '../../models/Alert';
import { DatabaseService } from '../../models/Database';
import { Monitor } from '../../models/Monitor';
import { QueueSource } from '../../models/Queue';
import { ViewWidget } from '../../models/View';
import { encrypt } from '../../utils/crypto';

afterEach(() => mock.restoreAll());

const store = (model: any, docs: any[]) => mock.method(model.collection, 'find', () => ({
  async *[Symbol.asyncIterator]() { yield* docs; },
}));

process.env.ENCRYPTION_KEY = 'k'.repeat(32);

test('reports what this release refuses, without printing queries or URLs', async () => {
  store(ViewWidget, [{ _id: 'w1', query: [{ $match: { a: 1 } }] }, { _id: 'w2', query: [{ $lookup: { from: 'users' } }] }, { _id: 'w3' }]);
  store(AlertCondition, [{ _id: 'c1', query: { $where: 'SECRET' } }, { _id: 'c2', query: {} }]);
  store(AlertDestination, [
    { _id: 'd1', config: { webhookUrl: 'https://93.184.216.34/ok' } },
    { _id: 'd2', config: { webhookUrl: 'http://10.0.0.5:8065/hooks/SECRET' } },
    { _id: 'd3', config: { webhookUrl: 'http://localhost/SECRET' } },
  ]);
  store(Monitor, [{ _id: 'm1', url: 'https://93.184.216.34/ok' }, { _id: 'm2', url: 'http://192.168.0.7/SECRET' }]);
  store(DatabaseService, [
    { _id: 'b1', encryptedUri: encrypt('mongodb://user:SECRET@93.184.216.34:27017,10.1.1.1:27017/db') },
    { _id: 'b2', encryptedUri: encrypt('postgresql://user:SEC/SECRET@93.184.216.34/db') },
    { _id: 'b3', encryptedUri: encrypt('rediss://:SECRET@93.184.216.34:6380') },
  ]);
  store(QueueSource, [
    { _id: 'q1', encryptedConfig: encrypt(JSON.stringify({ brokers: ['93.184.216.34:9092', '127.0.0.1:9092'], password: 'SECRET' })) },
    { _id: 'q3', encryptedConfig: encrypt('SECRET is not JSON') },
    { _id: 'q2', encryptedConfig: encrypt(JSON.stringify({ apiUrl: 'https://93.184.216.34', password: 'SECRET' })) },
  ]);
  const lines: string[] = [];
  mock.method(console, 'log', (line: string) => { lines.push(line); });
  assert.equal(await checkStoredConfig(), 4);
  const output = lines.join('\n');
  for (const id of ['w2', 'c1', 'd2', 'd3', 'm2', 'b1', 'b2', 'q1', 'q3']) assert.match(output, new RegExp(` ${id} `));
  for (const id of ['w1', 'w3', 'c2', 'd1', 'm1', 'b3', 'q2']) assert.doesNotMatch(output, new RegExp(` ${id} `));
  assert.match(output, /5 monitors have a private or unknown address/);
  assert.doesNotMatch(output, /SEC/);
});
