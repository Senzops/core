import { query } from './setup';
import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { drainDeliveries, enqueueDelivery, hasPendingDelivery } from '../../services/deliveryQueue';
import * as alertTransport from '../../services/alertTransport';
import * as aiQueue from '../../lib/aiQueue';
import * as systemLock from '../../services/systemLock';
import { runAlertWatchdogSweep } from '../../worker/alertWatchdog';
import * as Alert from '../../models/Alert';
import { ApmService, ApmTrace } from '../../models/Apm';

afterEach(() => mock.restoreAll());

/** A delivery that finishes when told to. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { open, opened };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('one owner cannot hold up another, and a key keeps its order', async () => {
  const stuck = gate();
  const log: string[] = [];
  for (let i = 0; i < 8; i++) enqueueDelivery('slow', `c${i}`, async () => { log.push(`slow${i}`); await stuck.opened; });
  enqueueDelivery('slow', 'c0', async () => { log.push('slow0 again'); });
  enqueueDelivery('fast', 'c0', async () => { log.push('fast'); });
  await tick();
  assert.deepEqual(log, ['slow0', 'slow1', 'slow2', 'slow3', 'slow4', 'fast']);
  assert.equal(hasPendingDelivery('fast', 'c0'), false);
  assert.equal(hasPendingDelivery('slow', 'c7'), true);

  await drainDeliveries(20); // gives up instead of hanging a shutdown
  assert.equal(hasPendingDelivery('slow', 'c0'), true);
  stuck.open();
  await drainDeliveries(1000);
  assert.equal(log.length, 10);
  assert.ok(log.indexOf('slow0 again') > log.indexOf('slow0'));
  assert.equal(hasPendingDelivery('slow', 'c0'), false);
});

test('a failing delivery frees its slot', async () => {
  let ran = false;
  enqueueDelivery('o', 'k', async () => { throw new Error('boom'); });
  enqueueDelivery('o', 'k', async () => { ran = true; });
  await drainDeliveries(1000);
  assert.ok(ran);
});

test('a dead webhook does not delay the sweep, repeat itself or lose the resolution', async () => {
  const condition = (id: string, ownerId: string) => ({
    _id: id, ownerId, policyId: 'p', target: 'apm', name: id, query: [], frequency: 'always',
    threshold: { operator: 'gt', value: 0, windowMins: 1 },
  });
  const incidents: Record<string, any> = {};
  const timeline: string[] = [];
  const sent: string[] = [];
  const webhook = gate();
  let count = 1;

  mock.method(systemLock, 'acquireSystemLock', async () => ({ release: async () => {} }));
  mock.method(aiQueue, 'enqueueIncidentAnalysis', async () => {});
  mock.method(alertTransport, 'dispatchAlert', async (destination: any, incident: any, c: any) => {
    sent.push(`${c.name} ${incident.status}`);
    if (c.name === 'dead') await webhook.opened;
  });
  mock.method(Alert.AlertCondition, 'find', () => query([condition('dead', 'mallory'), condition('healthy', 'alice')]));
  mock.method(Alert.AlertSilence, 'find', () => query([]));
  mock.method(Alert.AlertPolicy, 'findById', () => { const q = query({ destinations: [{ name: 'd' }] }); q.populate = () => q; return q; });
  mock.method(Alert.IncidentCounter, 'findOneAndUpdate', () => query({ seq: 1 }));
  mock.method(Alert.AlertIncident, 'findOne', async (filter: any) => {
    const found = incidents[filter.conditionId];
    return found?.status === 'open' ? { ...found, save: async function (this: any) { incidents[filter.conditionId] = this; } } : null;
  });
  mock.method(Alert.AlertIncident, 'create', async (doc: any) => (incidents[doc.conditionId] = { _id: `i-${doc.conditionId}`, ...doc }));
  mock.method(Alert.AlertIncident, 'updateOne', async (filter: any, update: any) => { timeline.push(`${filter._id} ${update.$push.timeline.message}`); });
  mock.method(ApmService, 'find', () => query([]));
  mock.method(ApmTrace, 'aggregate', async () => [{ total: count }]);

  await runAlertWatchdogSweep(); // would hang here if delivery were awaited
  await tick();
  assert.deepEqual(sent, ['dead open', 'healthy open']);
  await runAlertWatchdogSweep();
  await tick();
  assert.deepEqual(sent.slice(2), ['healthy open'], 'the busy destination gets no backlog');
  count = 0;
  await runAlertWatchdogSweep();
  await tick();
  assert.equal(incidents.dead.status, 'resolved', 'state does not wait for delivery');
  assert.deepEqual(sent.slice(3), ['healthy resolved']);

  webhook.open();
  await drainDeliveries(1000);
  assert.deepEqual(sent.slice(4), ['dead resolved'], 'resolution arrives after the firing notice');
  assert.deepEqual(timeline.filter((entry) => entry.startsWith('i-dead')), [
    'i-dead Notifications dispatched to policy destinations', 'i-dead Resolution notifications dispatched',
  ]);
});
