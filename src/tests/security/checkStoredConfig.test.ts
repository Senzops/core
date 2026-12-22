import './setup';
import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { checkStoredConfig } from '../../scripts/checkStoredConfig';
import { AlertCondition, AlertDestination } from '../../models/Alert';
import { ViewWidget } from '../../models/View';

afterEach(() => mock.restoreAll());

const store = (model: any, docs: any[]) => mock.method(model.collection, 'find', () => ({
  async *[Symbol.asyncIterator]() { yield* docs; },
}));

test('reports what this release refuses, without printing queries or URLs', async () => {
  store(ViewWidget, [{ _id: 'w1', query: [{ $match: { a: 1 } }] }, { _id: 'w2', query: [{ $lookup: { from: 'users' } }] }, { _id: 'w3' }]);
  store(AlertCondition, [{ _id: 'c1', query: { $where: 'SECRET' } }, { _id: 'c2', query: {} }]);
  store(AlertDestination, [
    { _id: 'd1', config: { webhookUrl: 'https://93.184.216.34/ok' } },
    { _id: 'd2', config: { webhookUrl: 'http://10.0.0.5:8065/hooks/SECRET' } },
    { _id: 'd3', config: { webhookUrl: 'http://localhost/SECRET' } },
  ]);
  const lines: string[] = [];
  mock.method(console, 'log', (line: string) => { lines.push(line); });
  assert.equal(await checkStoredConfig(), 4);
  const output = lines.join('\n');
  for (const id of ['w2', 'c1', 'd2', 'd3']) assert.match(output, new RegExp(` ${id} `));
  for (const id of ['w1', 'w3', 'c2', 'd1']) assert.doesNotMatch(output, new RegExp(` ${id} `));
  assert.doesNotMatch(output, /SECRET/);
});
