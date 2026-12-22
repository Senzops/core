import './setup';
import test, { mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { SystemLock } from '../../models/Task';
import { acquireSystemLock } from '../../services/systemLock';

// In-memory stand-in for one collection with a unique index on lockName. It
// honours the filter, which is exactly what the previous code got wrong.
let doc: any;
const matches = (filter: any) => !!doc && doc.lockName === filter.lockName
  && (!filter.expiresAt || doc.expiresAt <= filter.expiresAt.$lte)
  && (!filter.lockedBy || doc.lockedBy === filter.lockedBy);

beforeEach(() => {
  doc = undefined;
  mock.method(SystemLock, 'findOneAndUpdate', async (filter: any, update: any) => {
    if (doc && !matches(filter)) throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    doc = { lockName: filter.lockName, ...update.$set };
    return doc;
  });
  mock.method(SystemLock, 'deleteOne', async (filter: any) => { if (matches(filter)) doc = undefined; });
});
afterEach(() => mock.restoreAll());

test('a held lock excludes everyone, including the same worker', async () => {
  assert.ok(await acquireSystemLock('sweep', 'w1', 60_000));
  assert.equal(await acquireSystemLock('sweep', 'w2', 60_000), null);
  assert.equal(await acquireSystemLock('sweep', 'w1', 60_000), null);
});

test('releasing or expiring frees it', async () => {
  const first = await acquireSystemLock('sweep', 'w1', 60_000);
  await first!.release();
  assert.ok(await acquireSystemLock('sweep', 'w2', -1));
  assert.ok(await acquireSystemLock('sweep', 'w3', 60_000));
});

test('a holder that overran cannot release its successor', async () => {
  const stale = await acquireSystemLock('sweep', 'w1', -1);
  assert.ok(await acquireSystemLock('sweep', 'w1', 60_000));
  await stale!.release();
  assert.equal(await acquireSystemLock('sweep', 'w2', 60_000), null);
});

test('the lock name has a unique index, which exclusion relies on', () => {
  assert.equal((SystemLock.schema.path('lockName') as any).options.unique, true);
});

test('database errors are not mistaken for a busy lock', async () => {
  mock.method(SystemLock, 'findOneAndUpdate', async () => { throw new Error('connection lost'); });
  await assert.rejects(acquireSystemLock('sweep', 'w1', 60_000), /connection lost/);
});

test('a slow holder renews its lock, and stops once released', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  try {
    mock.method(SystemLock, 'updateOne', async (filter: any, update: any) => { if (matches(filter)) Object.assign(doc, update.$set); });
    const slow = await acquireSystemLock('sweep', 'w1', 55_000);
    for (let i = 0; i < 6; i++) mock.timers.tick(20_000); // 120 s, over twice the TTL
    assert.equal(await acquireSystemLock('sweep', 'w2', 55_000), null);
    await slow!.release();
    assert.ok(await acquireSystemLock('sweep', 'w2', 55_000));
  } finally {
    mock.timers.reset();
  }
});

test('a hung holder eventually loses the lock', async () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  try {
    mock.method(SystemLock, 'updateOne', async (filter: any, update: any) => { if (matches(filter)) Object.assign(doc, update.$set); });
    await acquireSystemLock('sweep', 'w1', 55_000);
    for (let i = 0; i < 40; i++) mock.timers.tick(20_000);
    assert.ok(await acquireSystemLock('sweep', 'w2', 55_000));
  } finally {
    mock.timers.reset();
  }
});
