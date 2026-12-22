// Everything that is monitored: created, fed, read, changed and deleted.
import { ago, used, type Client } from '../client';
import {
  AI_TRACE, log, makeAi, makeApm, makeDatabase, makeFirebase, makeLogs, makeQueue, makeRum, makeTask, makeUptime, makeVps, makeWebsite, RANGE, RUM_TRACE, TRACE, vpsStats,
} from '../data';
import { seedDatabase, seedFirebase, seedQueueRollups, seedUptime } from '../seed';

const MISSING = 'f'.repeat(24);
/** What the API answers today when a body fails its schema. */
const INVALID = 500;

/** What every kind has in common: list, rename, unknown id, delete. */
const manage = async (t: Client, base: string, id: string, change: object, remove = `${base}/${id}`) => {
  await t.get(`${base}/list`);
  await t.put(`${base}/${id}`, change);
  await t.put(`${base}/${MISSING}`, change, { expect: 404 });
  await t.delete(remove);
  await t.get(`${base}/list`);
};

export const vps = async (t: Client) => {
  await t.get('/api/vps/list');
  const { id, apiKey } = await makeVps(t);
  await t.post('/api/vps/register', { name: '' }, { expect: INVALID });
  await t.post('/api/ingest/stats', vpsStats(20, 1), { as: 'none', headers: { 'x-vps-id': id, 'x-api-key': 'wrong' }, expect: 401 });
  await t.post('/api/ingest/stats', { cpu: 1 }, { as: 'none', headers: { 'x-vps-id': id, 'x-api-key': apiKey }, expect: INVALID });
  await t.get(`/api/vps/${id}/stats?range=1h`);
  await t.get(`/api/vps/${id}/stats?${RANGE}`);
  await manage(t, '/api/vps', id, { name: 'alice server 2' });
};

export const web = async (t: Client) => {
  const { id, browser } = await makeWebsite(t);
  await t.post('/api/web/register', { name: 'alice', domain: 'no domain' }, { expect: INVALID });
  await t.post('/api/ingest/web', { webId: id }, { as: 'none', headers: browser, expect: 400 });
  await t.get(`/api/web/${id}/stats?range=1h`);
  await t.get(`/api/web/${id}/stats?range=1h&path=/pricing`);
  await t.get(`/api/web/${id}/events?range=1h&event=signup`);
  await t.get(`/api/web/${id}/realtime`);
  await t.get(`/api/web/${id}/retention?range=7d`);
  await t.get(`/api/web/${id}/paths?range=1h`);

  const { funnel } = await t.post(`/api/web/${id}/funnels`, { name: 'alice signup', steps: [{ type: 'page', value: '/' }, { type: 'page', value: '/pricing' }, { type: 'event', value: 'signup' }] });
  await t.get(`/api/web/${id}/funnels`);
  await t.get(`/api/web/${id}/funnels/${funnel._id}/analyze?range=1h`);
  await t.put(`/api/web/${id}/funnels/${funnel._id}`, { name: 'alice signup 2' });
  await t.delete(`/api/web/${id}/funnels/${funnel._id}`);

  const { annotation } = await t.post(`/api/web/${id}/annotations`, { date: ago(30), text: 'alice launched', color: '#ff0000' });
  await t.get(`/api/web/${id}/annotations?range=1h`);
  await t.put(`/api/web/${id}/annotations/${annotation._id}`, { text: 'alice launched again' });
  await t.delete(`/api/web/${id}/annotations/${annotation._id}`);

  const { key } = await t.post(`/api/web/${id}/keys`, { name: 'alice reports' });
  const api = { as: 'none' as const, headers: { authorization: `Bearer ${key}` } };
  await t.get('/api/v1/web/overview?range=1h', api);
  await t.get('/api/v1/web/timeseries?range=1h', api);
  for (const dimension of ['path', 'country', 'browser', 'referrer']) await t.get(`/api/v1/web/breakdown?range=1h&dimension=${dimension}`, api);
  await t.get('/api/v1/web/breakdown?range=1h&dimension=path&format=csv', api);
  await t.get('/api/v1/web/events?range=1h', api);
  await t.get('/api/v1/web/overview?range=1h', { as: 'none', headers: { authorization: 'Bearer wrong' }, expect: 403 });
  const [{ _id: keyId }] = await t.get(`/api/web/${id}/keys`, { until: used });
  await t.delete(`/api/web/${id}/keys/${keyId}`);
  await t.get('/api/v1/web/overview?range=1h', { ...api, expect: 403 });
  await manage(t, '/api/web', id, { name: 'alice site 2' });
};

export const apm = async (t: Client) => {
  const { id, apiKey } = await makeApm(t);
  await t.post('/api/ingest/apm', [], { as: 'none', headers: { 'x-service-api-key': 'wrong' }, expect: 401 });
  // SDKs before 1.0 send a plain list
  await t.ingest('/api/ingest/apm', { 'x-service-api-key': apiKey }, [{ method: 'POST', route: '/old', path: '/old', status: 200, duration: 10, timestamp: ago(15) }], { mask: ['traceId'] });
  await t.get(`/api/apm/${id}/stats?range=1h`);
  await t.get(`/api/apm/${id}/stats?${RANGE}`);
  await t.get(`/api/apm/${id}/stats?range=1h&method=GET&route=${encodeURIComponent('/orders/:id')}`);
  await t.get(`/api/apm/${id}/runtime?range=1h`);
  await t.get(`/api/apm/${id}/invocations?range=1h&method=GET&route=${encodeURIComponent('/orders/:id')}`);
  await t.get(`/api/apm/${id}/trace/${TRACE}`);
  await t.get(`/api/apm/${id}/trace/${TRACE}/errors`);
  await t.get(`/api/apm/${id}/trace/${TRACE}/logs`);
  await t.get(`/api/apm/${id}/trace/${'9'.repeat(32)}`, { expect: 404 });

  const { errors, groups } = await t.get('/api/errors?range=1h');
  const [group] = errors ?? groups;
  await t.get('/api/errors?range=1h&status=resolved&search=alice');
  await t.get(`/api/errors/${group._id}?range=1h`);
  await t.patch(`/api/errors/${group._id}/status`, { status: 'resolved' });
  await t.patch(`/api/errors/${group._id}/status`, { status: 'wrong' }, { expect: 400 });
  await t.get('/api/errors?range=1h&status=resolved');
  await manage(t, '/api/apm', id, { name: 'alice api 2' });
};

export const task = async (t: Client) => {
  const { id } = await makeTask(t);
  await t.post('/api/task/register', {}, { expect: 400 });
  await t.get(`/api/task/${id}/dashboard?range=1h`);
  await t.get(`/api/task/${id}/entity/send-invoices?range=1h`);
  await t.get(`/api/task/${id}/run/run-1`);
  await t.get(`/api/task/${id}/run/run-2`);
  await t.get(`/api/task/${id}/run/run-2/logs`);
  await manage(t, '/api/task', id, { name: 'alice jobs 2' });
};

export const rum = async (t: Client) => {
  const { id, headers } = await makeRum(t);
  await t.post('/api/rum/register', { name: 'alice' }, { expect: 400 });
  await t.post('/api/ingest/rum', { traces: [] }, { as: 'none', headers: { ...headers, 'x-service-api-key': 'wrong' }, expect: 401 });
  await t.get(`/api/rum/${id}/dashboard?range=1h`);
  await t.get(`/api/rum/${id}/dashboard?range=1h&path=/cart`);
  await t.get(`/api/rum/${id}/sessions?range=1h`);
  await t.get(`/api/rum/${id}/sessions/rum-session-1`);
  await t.get(`/api/rum/${id}/trace/${RUM_TRACE}`);
  await t.get(`/api/rum/${id}/trace/${RUM_TRACE}/logs`);
  await t.post('/api/ingest/rum/sourcemap', { release: '1.0', fileName: 'app.js', sourceMap: { version: 3, file: 'app.js', sources: ['buy.ts'], sourcesContent: ['alice()'], names: ['buy'], mappings: 'AAAAA' } }, { as: 'none', headers });
  const [sourcemap] = await t.get(`/api/rum/${id}/sourcemaps`);
  await t.post(`/api/rum/${id}/symbolicate`, { release: '1.0', stackTrace: 'Error: x\n    at buy (https://alice.example.com/app.js:1:1)' });
  await t.delete(`/api/rum/${id}/sourcemaps/${sourcemap._id}`);
  await manage(t, '/api/rum', id, { name: 'alice shop 2', samplingRate: 0.5 });
};

export const logs = async (t: Client) => {
  const { id, key } = await makeLogs(t);
  await t.ingest('/api/ingest/logs', { 'x-log-api-key': key }, log('debug', 'alice single line', 20));
  await t.ingest('/api/ingest/logs', { 'x-log-api-key': key, 'content-type': 'application/x-ndjson' }, `${JSON.stringify(log('info', 'alice line 1', 19))}\n${JSON.stringify(log('info', 'alice line 2', 18))}`);
  await t.post('/api/ingest/logs', [], { as: 'none', headers: { 'x-log-api-key': 'wrong' }, expect: 401 });
  const page = await t.get('/api/logs?range=1h&limit=2');
  await t.get(`/api/logs?range=1h&limit=2&cursor=${page.nextCursor}`);
  await t.get('/api/logs?range=1h&page=2&limit=2');
  await t.get('/api/logs?range=1h&search=crashed');
  await t.get(`/api/logs?range=1h&search=${encodeURIComponent('level:error')}`);
  await t.get('/api/logs/facets?range=1h&fields=level');
  await t.get('/api/logs/export?range=1h&format=csv');
  await t.get('/api/logs/export?range=1h&format=json');
  await t.get('/api/logs/ingest-stats');
  await t.get('/api/logs/key', { mask: ['key', 'prefix'] });
  await t.get('/api/logs/keys', { until: used });
  await t.get(`/api/logs/${page.logs[0]._id}`);
  await t.get(`/api/logs/${page.logs[1]._id}/context?limit=2`);
  await t.delete(`/api/logs/keys/${id}`);
  await t.post('/api/ingest/logs', [log('info', 'alice', 1)], { as: 'none', headers: { 'x-log-api-key': key }, expect: 401 });
};

export const ai = async (t: Client) => {
  const { id } = await makeAi(t);
  const base = `/api/ai/observability/${id}`;
  await t.get(base);
  for (const part of ['stats', 'consumers', 'reliability', 'traces', 'generations']) await t.get(`${base}/${part}?range=1h`);
  await t.get(`${base}/stats?range=1h&model=gpt-4o-mini`);
  await t.get(`${base}/traces?range=1h&userId=customer-1&limit=1`);
  await t.get(`${base}/generations?range=1h&status=error`);
  await t.post(`${base}/score`, { traceId: AI_TRACE, name: 'correct', dataType: 'boolean', value: 1 });
  await t.get(`${base}/trace/${AI_TRACE}`);
  await manage(t, '/api/ai/observability', id, { name: 'alice assistant 2', settings: { sampleRate: 0.5 } });
};

export const uptime = async (t: Client) => {
  const { id } = await makeUptime(t);
  await t.post('/api/uptime/register', { name: 'alice', url: 'no url', interval: '5' }, { expect: INVALID });
  await t.get(`/api/uptime/${id}/stats?range=1h`);
  await seedUptime(id, t.owner);
  await t.get(`/api/uptime/${id}/stats?range=1h`);
  await t.get(`/api/uptime/${id}/stats?${RANGE}`);

  const { board } = await t.post('/api/monitor-board', { name: 'alice board' });
  await t.put(`/api/monitor-board/${board._id}`, { layout: [{ i: id, x: 0, y: 0, w: 4, h: 2 }] });
  await t.get('/api/monitor-board');
  await t.get(`/api/monitor-board/${board._id}`);
  await t.get(`/api/monitor-board/${board._id}/summary?monitors=${id}&range=1h`);
  await t.delete(`/api/monitor-board/${board._id}`);
  await manage(t, '/api/uptime', id, { name: 'alice site check 2', interval: '10' });
};

export const database = async (t: Client) => {
  const { id } = await makeDatabase(t);
  await t.get(`/api/database/${id}/stats?range=1h`);
  await seedDatabase(id);
  await t.get(`/api/database/${id}/stats?range=1h`);
  await t.get(`/api/database/${id}/insights?range=1h`);
  await t.get(`/api/database/${id}/insights/digest-1?range=1h`);
  await t.get(`/api/database/${id}/indexes`);
  await t.get(`/api/database/${id}/operations`, { mask: ['operations', 'ops', 'serverTime', 'summary'] });
  await manage(t, '/api/database', id, { name: 'alice db 2' });
};

export const queue = async (t: Client) => {
  const { id } = await makeQueue(t);
  await makeTask(t);
  await t.post('/api/queue/register', { name: 'alice', system: 'bullmq' }, { expect: 400 });
  await t.post('/api/queue/register', { name: 'alice direct', system: 'bullmq', connection: { uri: t.stack.redisUrl, prefix: '{bull}' } }, { mask: ['discoveredQueues'] });
  await seedQueueRollups(id);
  await t.get('/api/queue/discovered');
  await t.get(`/api/queue/${id}/stats?range=1h`);
  await t.get(`/api/queue/${id}/stats?range=3d`);
  await t.get(`/api/queue/${id}/entity/alice-emails?range=1h`);
  await t.get(`/api/queue/${id}/executions?range=1h&queueName=alice-emails`);
  await manage(t, '/api/queue', id, { name: 'alice queue 2' });
};

export const firebase = async (t: Client) => {
  const { id } = await makeFirebase(t);
  await t.post('/api/firebase/register', { name: 'alice', serviceAccount: '{}' }, { expect: 400 });
  await seedFirebase(id);
  await t.get(`/api/firebase/${id}/stats?range=1h`);
  await manage(t, '/api/firebase', id, { name: 'alice firebase 2' });
};

const otlpValue = (value: unknown) => (typeof value === 'number' ? { intValue: value } : { stringValue: value });
const otlpAttributes = (values: object) => Object.entries(values).map(([key, value]) => ({ key, value: otlpValue(value) }));

export const otlp = async (t: Client) => {
  const { id, apiKey } = await makeApm(t);
  const nano = (minutes: number, ms = 0) => String((BigInt(Date.parse(ago(minutes))) + BigInt(ms)) * 1_000_000n);
  const headers = { authorization: `Bearer ${apiKey}`, 'x-forwarded-for': '8.8.8.8' };
  const resource = { attributes: otlpAttributes({ 'service.name': 'alice otlp' }) };
  const traceId = '7'.repeat(32);
  await t.ingest('/api/otlp/v1/traces', headers, { resourceSpans: [{ resource, scopeSpans: [{ spans: [
    { traceId, spanId: '5'.repeat(16), name: 'GET /otlp', kind: 2, startTimeUnixNano: nano(20), endTimeUnixNano: nano(20, 90), attributes: otlpAttributes({ 'http.request.method': 'GET', 'http.route': '/otlp', 'url.path': '/otlp', 'http.response.status_code': 200 }), status: {} },
    { traceId, spanId: '6'.repeat(16), parentSpanId: '5'.repeat(16), name: 'SELECT', kind: 3, startTimeUnixNano: nano(20, 10), endTimeUnixNano: nano(20, 40), attributes: otlpAttributes({ 'db.system': 'postgresql' }), status: {} },
  ] }] }] });
  await t.ingest('/api/otlp/v1/logs', headers, { resourceLogs: [{ resource, scopeLogs: [{ logRecords: [{ timeUnixNano: nano(20), severityText: 'ERROR', severityNumber: 17, body: { stringValue: 'alice otlp log' }, traceId, attributes: [] }] }] }] });
  await t.post('/api/otlp/v1/traces', { resourceSpans: [] }, { as: 'none', headers: { authorization: 'Bearer wrong' }, expect: 403 });
  await t.get(`/api/apm/${id}/trace/${traceId}`);
  await t.get(`/api/apm/${id}/trace/${traceId}/logs`);
};
