import './setup';
import test, { mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { cachedSchemaBytes, getDynamicSchema } from '../../controllers/schema';
import { AiGeneration, AiSource } from '../../models/Ai';
import { ApmService, ApmTrace } from '../../models/Apm';
import { DatabaseService, DbMetric } from '../../models/Database';
import { ErrorGroup } from '../../models/Error';
import { FirebaseMetric, FirebaseService } from '../../models/Firebase';
import { LogEvent } from '../../models/Log';
import { Monitor, MonitorRun } from '../../models/Monitor';
import { QueueMetric, QueueSource } from '../../models/Queue';
import { RumService, RumTrace } from '../../models/Rum';
import { RuntimeMetric } from '../../models/RuntimeMetric';
import { TaskRun, TaskService } from '../../models/Task';
import { Vps, VpsRun } from '../../models/Vps';
import { WebEvent, Website } from '../../models/Web';

const MODELS: any[] = [
  AiGeneration, AiSource, ApmService, ApmTrace, DatabaseService, DbMetric, ErrorGroup, FirebaseMetric,
  FirebaseService, LogEvent, Monitor, MonitorRun, QueueMetric, QueueSource, RumService, RumTrace,
  RuntimeMetric, TaskRun, TaskService, Vps, VpsRun, WebEvent, Website,
];
const TARGETS = ['apm', 'logs', 'vps', 'database', 'queue', 'uptime', 'rum', 'task', 'errors', 'runtime', 'web', 'firebase', 'ai'];

/** Documents per model, and every filter each model was asked for. */
let docs: Map<any, any[]>;
let filters: Map<any, any[]>;
let databaseDown = false;

const matches = (doc: any, filter: Record<string, any>) => Object.entries(filter).every(([key, cond]) =>
  cond?.$in ? cond.$in.some((v: any) => String(v) === String(doc[key])) : doc[key] === cond);

beforeEach(() => {
  docs = new Map();
  filters = new Map();
  for (const model of MODELS) {
    mock.method(model.collection, 'find', (filter: any = {}) => {
      filters.set(model, [...(filters.get(model) ?? []), filter]);
      const chain: any = { toArray: async () => {
        if (databaseDown) throw new Error('timed out');
        return (docs.get(model) ?? []).filter((d) => matches(d, filter));
      } };
      for (const name of ['sort', 'limit', 'maxTimeMS']) chain[name] = () => chain;
      return chain;
    });
  }
});
afterEach(() => mock.restoreAll());

const schemaFor = (ownerId: string, orgContext?: any): Promise<Record<string, { field: string; type: string }[]>> =>
  new Promise((resolve, reject) => {
    const res: any = { json: (body: any) => { resolve(body.schema); return res; } };
    getDynamicSchema({ ownerId, orgContext } as any, res, reject);
  });
const fields = (entries: { field: string }[]) => entries.map((e) => e.field);
const scans = () => filters.get(LogEvent)?.length ?? 0;

test('each owner sees only their own log attributes', async () => {
  docs.set(LogEvent, [
    { ownerId: 'alice', attributes: { aliceKey: 'a' } },
    { ownerId: 'mallory', attributes: { malloryKey: 1 } },
  ]);
  const alice = fields((await schemaFor('alice')).logs);
  assert.ok(alice.includes('attributes.aliceKey'));
  assert.ok(!alice.includes('attributes.malloryKey'));

  // Mallory calls right after Alice and must not get Alice's cached result.
  const mallory = fields((await schemaFor('mallory')).logs);
  assert.ok(mallory.includes('attributes.malloryKey'));
  assert.ok(!mallory.includes('attributes.aliceKey'));
});

test('events of a parent service are limited to the services the owner has', async () => {
  const mine = new mongoose.Types.ObjectId();
  const theirs = new mongoose.Types.ObjectId();
  docs.set(ApmService, [{ _id: mine, ownerId: 'carol', name: 'c' }, { _id: theirs, ownerId: 'trudy', name: 't' }]);
  docs.set(ApmTrace, [{ serviceId: mine, meta: { carolKey: 'c' } }, { serviceId: theirs, meta: { trudyKey: 't' } }]);

  const carol = fields((await schemaFor('carol')).apm);
  assert.ok(carol.includes('meta.carolKey') && carol.includes('service.name'));
  assert.ok(!carol.includes('meta.trudyKey'));
  assert.deepEqual(filters.get(ApmTrace), [{ serviceId: { $in: [mine] } }]);
});

test('an owner without data gets the standard fields and no secrets', async () => {
  const schema = await schemaFor('newcomer');
  assert.deepEqual(Object.keys(schema), TARGETS);
  for (const target of TARGETS) {
    assert.ok(schema[target].length > 0, target);
    for (const name of fields(schema[target])) {
      assert.doesNotMatch(name, /apiKey|encrypted|headers|ownerId|__v|\$\*/, `${target}: ${name}`);
    }
  }
  const type = (target: string, field: string) => schema[target].find((e) => e.field === field)?.type;
  assert.equal(type('logs', 'message'), 'string');
  assert.equal(type('logs', 'timestamp'), 'date');
  assert.equal(type('apm', 'serviceId'), 'objectId');
  assert.equal(type('apm', 'service.name'), 'string');
  assert.equal(type('logs', 'attributes'), undefined);
  assert.deepEqual(fields(schema.logs), fields(schema.logs).slice().sort((a, b) => a.localeCompare(b)));
});

test('a sampled field wins over the declared one', async () => {
  docs.set(LogEvent, [{ ownerId: 'dave', message: 42 }]);
  const entries = (await schemaFor('dave')).logs.filter((e) => e.field === 'message');
  assert.deepEqual(entries.map((e) => e.type), ['number']);
});

test('targets the member may not read are left out', async () => {
  const member = await schemaFor('org_1', { role: 'member', permissions: { logs: [] } });
  assert.ok(!('logs' in member));
  assert.ok('apm' in member);
  assert.ok('logs' in (await schemaFor('org_1', { role: 'owner', permissions: {} })));
});

test('parallel requests share one scan', async () => {
  await Promise.all([schemaFor('erin'), schemaFor('erin')]);
  assert.equal(scans(), 1);
  await schemaFor('erin');
  assert.equal(scans(), 1);
});

test('a failed scan is not cached', async () => {
  docs.set(LogEvent, [{ ownerId: 'frank', get broken(): never { throw new Error('boom'); } }]);
  await assert.rejects(schemaFor('frank'), /boom/);
  docs.set(LogEvent, []);
  assert.ok((await schemaFor('frank')).logs.length > 0);
});

test('a scan cut short by the database is retried after a minute, not after fifteen', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    mock.method(console, 'warn', () => {});
    docs.set(LogEvent, [{ ownerId: 'grace', attributes: { key: 'a' } }]);
    databaseDown = true;
    assert.ok(fields((await schemaFor('grace')).logs).includes('message'), 'standard fields still show');
    databaseDown = false;
    await schemaFor('grace');
    assert.equal(scans(), 1, 'no scan per request while the database struggles');
    mock.timers.tick(61_000);
    assert.ok(fields((await schemaFor('grace')).logs).includes('attributes.key'));
    mock.timers.tick(61_000);
    await schemaFor('grace');
    assert.equal(scans(), 2, 'a complete scan is kept');
  } finally {
    databaseDown = false;
    mock.timers.reset();
  }
});

test('wide attributes cannot fill the memory of the API', async () => {
  const MB = 1024 * 1024;
  const wide = (names: number) => Object.fromEntries(Array.from({ length: names }, (_, i) => [`key${i}`, 1]));

  // Too large to keep: answered in full, scanned again next time.
  docs.set(LogEvent, [{ ownerId: 'huge', attributes: wide(60_000) }]);
  const before = cachedSchemaBytes();
  assert.ok((await schemaFor('huge')).logs.length > 60_000);
  assert.equal(cachedSchemaBytes(), before);
  await schemaFor('huge');
  assert.equal(scans(), 2);

  // Many large ones: the oldest make room, the newest stays.
  docs.set(LogEvent, Array.from({ length: 14 }, (_, i) => ({ ownerId: `wide${i}`, attributes: wide(30_000) })));
  for (let i = 0; i < 14; i++) await schemaFor(`wide${i}`);
  assert.ok(cachedSchemaBytes() > 32 * MB && cachedSchemaBytes() <= 64 * MB, `${cachedSchemaBytes() / MB} MB`);
  const done = scans();
  await schemaFor('wide13');
  assert.equal(scans(), done);
  await schemaFor('wide0');
  assert.equal(scans(), done + 1);
});
