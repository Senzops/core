import { query } from './setup';
import test, { mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { isConditionSilenced } from '../../worker/alertWatchdog';
import { executeLivePreview } from '../../controllers/view/engine';
import { uploadSourceMap } from '../../controllers/rum/sourcemaps';
import { ingestRumBatch } from '../../controllers/rum/ingest';
import { requireIngestionQuota } from '../../middlewares/ingestionLimiter';
import { getGlobalErrors, getTraceErrors } from '../../controllers/error';
import { getLogApiKey } from '../../controllers/logs';
import { createPolicy, listDestinations } from '../../controllers/alerts';
import { createWidget, updateWidget } from '../../controllers/view/main';
import { createShare } from '../../controllers/view/share';
import { getTaskRunDetail } from '../../controllers/task/stats';
import { getRumTraceDetail } from '../../controllers/rum/stats';
import { simulateExpressCall } from '../../mcp/registry';
import { AiSource } from '../../models/Ai';
import { AlertDestination, AlertPolicy } from '../../models/Alert';
import { ApmService, ApmTrace } from '../../models/Apm';
import { DashboardShare } from '../../models/DashboardShare';
import { ErrorEvent, ErrorGroup } from '../../models/Error';
import { LogApiKey } from '../../models/Log';
import { Monitor, MonitorRun } from '../../models/Monitor';
import { QueueSource } from '../../models/Queue';
import { RumService, RumTrace } from '../../models/Rum';
import { Subscription } from '../../models/Subscription';
import { TaskRun, TaskService } from '../../models/Task';
import { SavedView, ViewWidget } from '../../models/View';
import { Vps } from '../../models/Vps';
import { Website } from '../../models/Web';

afterEach(() => mock.restoreAll());

const A = '64b00000000000000000000a';
const B = '64b00000000000000000000b';

/** Calls a controller or middleware and resolves with its response. */
const call = (handler: any, req: any): Promise<{ status: number; body: any }> => new Promise((resolve, reject) => {
  let status = 200;
  const res: any = { status: (code: number) => { status = code; return res; }, json: (body: any) => { resolve({ status, body }); return res; } };
  Promise.resolve(handler({ headers: {}, query: {}, params: {}, body: {}, ownerId: 'alice', ...req }, res,
    (err: any) => (err ? reject(err) : resolve({ status: 0, body: 'next' })))).catch(reject);
});

test("a silence only affects its owner's alerts", async () => {
  const condition = { _id: A, policyId: A, ownerId: 'alice', target: 'apm' };
  for (const scope of [{}, { targets: ['apm'] }]) {
    assert.equal(await isConditionSilenced(condition, [{ ownerId: 'mallory', scope }]), false);
    assert.equal(await isConditionSilenced(condition, [{ ownerId: 'alice', scope }]), true);
  }
});

test('an ingest key must be a string, wherever it comes from', async () => {
  const lookup = mock.method(RumService, 'findOne', () => query({ _id: A, ownerId: 'victim', domains: ['*'] }));
  const operator = { $gt: '' };
  for (const handler of [uploadSourceMap, ingestRumBatch, requireIngestionQuota]) {
    for (const req of [{ body: { apiKey: operator, fileName: 'a.js', sourceMap: '{}' } }, { query: { apiKey: operator } }]) {
      assert.equal((await call(handler, { ...req, ownerId: undefined })).status, 401);
    }
  }
  assert.equal(lookup.mock.callCount(), 0);
});

test('a log line may carry its own webId attribute of any type', async () => {
  const owner = { ownerId: 'alice' };
  for (const model of [ApmService, RumService, TaskService, QueueSource, AiSource, Vps, LogApiKey]) {
    mock.method(model as any, 'findOne', () => query(model === LogApiKey ? owner : null));
  }
  const website = mock.method(Website, 'findById', () => query(null));
  mock.method(Subscription, 'findOne', () => query({ planId: 'pro', status: 'active', currentMonthBytes: 0 }));
  for (const webId of [{ a: 1 }, ['x'], true, 7]) {
    const req = { ownerId: undefined, headers: { 'x-log-api-key': 'k' }, body: { message: 'hi', webId } };
    assert.equal((await call(requireIngestionQuota, req)).body, 'next', JSON.stringify(webId));
  }
  assert.equal(website.mock.callCount(), 0);
});

test('traces, runs and their errors are only returned to the owner of the service', async () => {
  const services: any[] = [ApmService, RumService, TaskService, AiSource];
  let owned: any; // The one collection that holds service A, which belongs to alice
  for (const model of services) {
    mock.method(model, 'exists', async (f: any) => (model === owned && f._id === A && f.ownerId === 'alice' ? { _id: A } : null));
  }
  mock.method(TaskRun as any, 'findOne', () => query({ runId: 'r', spans: [], timestamp: new Date(0) }));
  mock.method(RumTrace as any, 'findOne', () => query({ traceId: 't', spans: [], timestamp: new Date(0) }));
  mock.method(ErrorEvent as any, 'find', () => query([{ message: 'secret' }]));
  mock.method(ApmService as any, 'find', () => query([]));
  mock.method(ApmTrace as any, 'find', () => query([]));

  const params = { id: A, traceId: 't', runId: 'r' };
  const cases: [any, any[], any][] = [
    [getTraceErrors, services, { status: 200, data: { errors: [] } }], // RUM pages use this route with a RUM id
    [getTaskRunDetail, [TaskService], { status: 404, data: { error: 'Task Run not found' } }],
    [getRumTraceDetail, [RumService], { status: 404, data: { error: 'RUM Trace not found' } }],
  ];
  for (const [handler, models, refusal] of cases) {
    for (owned of models) {
      const mine = await simulateExpressCall(handler, { ownerId: 'alice' } as any, params);
      assert.equal(mine.status, 200);
      assert.ok(mine.data.run || mine.data.trace || mine.data.errors.length === 1, `${handler.name} ${owned.modelName}`);
      for (const ownerId of ['mallory', 'senzor-demo-account']) {
        assert.deepEqual(await simulateExpressCall(handler, { ownerId } as any, params), refusal);
      }
    }
  }
});

test('monitor credentials are removed before a user query runs', async () => {
  mock.method(Monitor, 'find', () => query([]));
  mock.method(Subscription, 'findOne', () => query({ planId: 'pro' }));
  let pipeline: any[] = [];
  mock.method(MonitorRun, 'aggregate', async (stages: any[]) => { pipeline = stages; return []; });
  await call(executeLivePreview, { body: { target: 'uptime', query: [{ $project: { h: '$service.headers' } }] } });
  const unset = pipeline.findIndex((stage) => stage.$unset);
  assert.ok(unset > 0 && unset < pipeline.findIndex((stage) => stage.$project));
  for (const field of ['service.headers', 'service.body', 'service.apiKey']) assert.ok(pipeline[unset].$unset.includes(field));
});

test('a widget query needs read access to the telemetry it targets', async () => {
  const orgContext = { orgId: 'o', memberId: 'm', role: 'member', permissions: { logs: [] } };
  assert.equal((await call(executeLivePreview, { orgContext, body: { target: 'logs', query: {} } })).status, 403);

  // Neither can it be published: not as a widget, nor by sharing someone else's.
  mock.method(ViewWidget, 'findOne', () => query({ _id: A, target: 'logs' }));
  assert.equal((await call(createWidget, { orgContext, body: { viewId: A, target: 'logs', query: {} } })).status, 403);
  assert.equal((await call(updateWidget, { orgContext, params: { id: A }, body: { name: 'x' } })).status, 403);

  let targets = ['apm', 'logs'];
  mock.method(SavedView, 'findOne', () => query({ _id: A, name: 'v' }));
  mock.method(SavedView, 'exists', () => query({ _id: A }));
  mock.method(ViewWidget, 'distinct', async () => targets);
  mock.method(DashboardShare, 'countDocuments', async () => 0);
  mock.method(DashboardShare, 'create', async (doc: any) => ({ _id: A, ...doc, toObject: () => ({ _id: A, ...doc }) }));
  const share = { orgContext, user: { uid: 'bob' }, body: { scopeType: 'savedview', scopeId: A } };
  assert.equal((await call(createShare, share)).status, 403);
  targets = ['apm'];
  assert.equal((await call(createShare, share)).status, 201);
});

test("another tenant's serviceId returns no error trend", async () => {
  const matched: any[] = [];
  mock.method(Subscription, 'findOne', () => query({ planId: 'pro' }));
  const none: any = query([]);
  none.skip = () => none; none.populate = () => none;
  mock.method(ErrorGroup, 'find', () => none);
  mock.method(ErrorGroup, 'countDocuments', async () => 0);
  mock.method(ErrorEvent, 'aggregate', async (stages: any[]) => { matched.push(stages[0].$match.serviceId.$in.map(String)); return []; });
  mock.method(ApmService, 'find', () => query([{ _id: A }]));
  mock.method(TaskService, 'find', () => query([]));
  mock.method(RumService, 'find', () => query([]));
  for (const serviceId of [B, A, undefined]) await call(getGlobalErrors, { query: { serviceId } });
  assert.deepEqual(matched, [[], [], [A], [A], [A], [A]]);
});

test('demo mode cannot obtain a log ingest key', async () => {
  const lookup = mock.method(LogApiKey, 'findOne', () => query(null));
  assert.equal((await call(getLogApiKey, { user: { uid: 'demo', isDemo: true } })).status, 403);
  assert.equal(lookup.mock.callCount(), 0);
});

test('a policy can only use destinations of its owner', async () => {
  mock.method(AlertPolicy, 'create', async (doc: any) => doc);
  mock.method(AlertDestination, 'countDocuments', async (filter: any) => filter._id.$in.filter((id: string) => id === A && filter.ownerId === 'alice').length);
  assert.equal((await call(createPolicy, { body: { name: 'p', destinations: [A, B] } })).status, 400);
  assert.equal((await call(createPolicy, { body: { name: 'p', destinations: [{ $gt: '' }] } })).status, 400);
  assert.equal((await call(createPolicy, { body: { name: 'p', destinations: [A, A] } })).status, 201);
  assert.equal((await call(createPolicy, { body: { name: 'p' } })).status, 201);
});

test('webhook secrets are shown only to members who can edit alerts', async () => {
  const config = { webhookUrl: 'https://hooks.example.com/T0/secret', headers: { Authorization: 'x' }, secret: 's' };
  mock.method(AlertDestination, 'find', () => query([{ name: 'd', type: 'webhook', config }]));
  const asRole = async (role?: string) => (await call(listDestinations, {
    orgContext: role && { orgId: 'o', memberId: 'm', role, permissions: {} },
  })).body.destinations[0].config;
  assert.deepEqual(await asRole('viewer'), { webhookUrl: 'https://hooks.example.com/…' });
  assert.deepEqual(await asRole('member'), config);
  assert.deepEqual(await asRole(), config);

  const redacted = { webhookUrl: 'https://hooks.example.com/…' };
  assert.deepEqual((await call(listDestinations, { user: { uid: 'demo', isDemo: true } })).body.destinations[0].config, redacted);
  assert.deepEqual((await simulateExpressCall(listDestinations, { ownerId: 'alice' })).data.destinations[0].config, redacted);
});
