// What is built on top of the telemetry: alerts, saved views, public links, MCP, exports.
import { ago, used, type Client } from '../client';
import {
  AI_TRACE, makeAi, makeApm, makeDatabase, makeFirebase, makeLogs, makeQueue, makeRum, makeTask, makeUptime, makeVps, makeWebsite, RUM_TRACE, TRACE,
} from '../data';
import { seedDatabase, seedFirebase, seedIncident, seedUptime } from '../seed';

/** One of everything, filled with telemetry. */
const makeEverything = async (t: Client) => {
  const made = {
    apm: await makeApm(t), rum: await makeRum(t), task: await makeTask(t), ai: await makeAi(t), web: await makeWebsite(t), vps: await makeVps(t),
    uptime: await makeUptime(t), database: await makeDatabase(t), queue: await makeQueue(t), firebase: await makeFirebase(t), logs: await makeLogs(t),
  };
  await seedUptime(made.uptime.id, t.owner);
  await seedDatabase(made.database.id);
  await seedFirebase(made.firebase.id);
  // Creating these is recorded by their own suites
  t.exchanges = [];
  return made;
};

export const alerts = async (t: Client) => {
  await makeApm(t);
  const { destination } = await t.post('/api/alerts/destinations', { name: 'alice hook', type: 'webhook', config: { webhookUrl: 'https://hooks.example.com/1' } });
  await t.post('/api/alerts/destinations', { name: 'alice', type: 'webhook', config: { webhookUrl: 'http://169.254.169.254/' } }, { expect: 400 });
  await t.put(`/api/alerts/destinations/${destination._id}`, { name: 'alice hook 2' });
  await t.get('/api/alerts/destinations');

  const { policy } = await t.post('/api/alerts/policies', { name: 'alice policy', description: 'Orders', destinations: [destination._id] });
  await t.post('/api/alerts/policies', { name: 'stolen', destinations: [destination._id] }, { as: 'outsider', expect: 400 });
  await t.put(`/api/alerts/policies/${policy._id}`, { name: 'alice policy 2' });

  const threshold = { operator: 'gt', value: 0, windowMins: 60 };
  const rule = { policyId: policy._id, name: 'alice errors', target: 'apm', query: { status: { $gte: 500 } }, threshold, severity: 'high', frequency: 'once', labels: ['shop'] };
  const { condition } = await t.post('/api/alerts/conditions', rule);
  await t.post('/api/alerts/conditions', rule, { as: 'outsider', expect: 403 });
  await t.post('/api/alerts/conditions', { ...rule, query: { $where: 'sleep(1)' } }, { expect: 400 });
  await t.post('/api/alerts/conditions/test', { target: 'apm', query: rule.query, threshold });
  await t.put(`/api/alerts/conditions/${condition._id}`, { name: 'alice errors 2' });
  await t.post(`/api/alerts/conditions/${condition._id}/mute`, { durationMins: 30 });
  await t.post(`/api/alerts/conditions/${condition._id}/unmute`);
  await t.get('/api/alerts/policies');
  await t.get(`/api/alerts/policies/${policy._id}`);

  const [first, second] = [await seedIncident(t.owner, policy._id, condition._id, 1), await seedIncident(t.owner, policy._id, condition._id, 2)];
  await t.get('/api/alerts/incidents');
  await t.get('/api/alerts/incidents?status=open&severity=high&limit=1&offset=1');
  await t.get(`/api/alerts/incidents/${first}`);
  await t.get(`/api/alerts/incidents/${first}/analysis`);
  await t.patch(`/api/alerts/incidents/${first}/severity`, { severity: 'critical' });
  await t.patch(`/api/alerts/incidents/${first}/assign`, { assigneeId: t.owner });
  await t.post(`/api/alerts/incidents/${first}/notes`, { content: 'alice is looking' });
  await t.patch(`/api/alerts/incidents/${first}/status`, { status: 'acknowledged' });
  await t.patch(`/api/alerts/incidents/${first}/status`, { status: 'wrong' }, { expect: 400 });
  await t.post(`/api/alerts/incidents/${first}/analysis`);
  await t.post('/api/alerts/incidents/bulk', { incidentIds: [first, second], action: 'resolve' });
  await t.get('/api/alerts/incidents');

  const { silence } = await t.post('/api/alerts/silences', { name: 'alice deploy', reason: 'Release', startsAt: ago(10), endsAt: ago(-60), scope: { policyIds: [policy._id] } });
  await t.get('/api/alerts/silences?active=true');
  await t.delete(`/api/alerts/silences/${silence._id}`);
  await t.delete(`/api/alerts/conditions/${condition._id}`);
  await t.delete(`/api/alerts/policies/${policy._id}`);
  await t.delete(`/api/alerts/destinations/${destination._id}`);
};

export const views = async (t: Client) => {
  await makeApm(t);
  await makeLogs(t);
  const { view } = await t.post('/api/views', { name: 'alice view', description: 'Orders' });
  const byRoute = [{ $group: { _id: '$route', count: { $sum: 1 }, slowest: { $max: '$duration' } } }, { $sort: { _id: 1 } }];
  const chart = { viewId: view._id, name: 'alice routes', target: 'apm', query: byRoute, visualization: 'bar', config: {} };
  const { widget } = await t.post('/api/views/widgets', chart);
  await t.post('/api/views/widgets', chart, { as: 'outsider', expect: 403 });
  await t.post('/api/views/execute', { target: 'apm', query: byRoute, range: '1h' });
  await t.post('/api/views/execute', { target: 'apm', query: { status: 500 }, range: '1h' });
  await t.post('/api/views/execute', { target: 'logs', query: [{ $group: { _id: '$level', count: { $sum: 1 } } }, { $sort: { _id: 1 } }], range: '1h' });
  await t.post('/api/views/execute', { target: 'apm', query: [{ $lookup: { from: 'users', localField: '_id', foreignField: '_id', as: 'x' } }], range: '1h' }, { expect: 400 });
  await t.put(`/api/views/widgets/${widget._id}`, { name: 'alice routes 2' });
  await t.get(`/api/views/widgets/${widget._id}/data?range=1h`);
  await t.put(`/api/views/${view._id}`, { name: 'alice view 2', layout: [{ i: widget._id, x: 0, y: 0, w: 6, h: 4 }] });
  await t.get('/api/views');
  await t.get(`/api/views/${view._id}`);
  await t.delete(`/api/views/widgets/${widget._id}`);
  await t.delete(`/api/views/${view._id}`);
  await t.get('/api/schema');
  await t.get('/api/dashboard/capabilities');
};

export const shares = async (t: Client) => {
  const made = await makeEverything(t);
  const { funnel } = await t.post(`/api/web/${made.web.id}/funnels`, { name: 'alice signup', steps: [{ type: 'page', value: '/' }] });
  const { board } = await t.post('/api/monitor-board', { name: 'alice board' });
  await t.put(`/api/monitor-board/${board._id}`, { layout: [{ i: made.uptime.id, x: 0, y: 0, w: 4, h: 2 }] });
  const { view } = await t.post('/api/views', { name: 'alice view' });
  const { widget } = await t.post('/api/views/widgets', { viewId: view._id, name: 'alice errors', target: 'apm', query: { status: 500 }, visualization: 'table', config: {} });

  const pages: Record<string, [string, string[]]> = {
    apm: [made.apm.id, ['apm/ID/stats', 'apm/ID/runtime', 'apm/ID/invocations?method=GET&route=%2Forders%2F%3Aid', `apm/ID/trace/${TRACE}`, `apm/ID/trace/${TRACE}/errors`]],
    rum: [made.rum.id, ['rum/ID/dashboard', 'rum/ID/sessions', 'rum/ID/sessions/rum-session-1', `rum/ID/trace/${RUM_TRACE}`]],
    uptime: [made.uptime.id, ['uptime/ID/stats']],
    monitorboard: [board._id, ['monitor-board/ID', `monitor-board/ID/summary?monitors=${made.uptime.id}`]],
    database: [made.database.id, ['database/ID/stats', 'database/ID/insights', 'database/ID/indexes', 'database/ID/insights/digest-1']],
    queue: [made.queue.id, ['queue/ID/stats']],
    firebase: [made.firebase.id, ['firebase/ID/stats']],
    ai: [made.ai.id, [...['stats', 'traces', 'generations', 'consumers', 'reliability'].map((part) => `ai/observability/ID/${part}`), `ai/observability/ID/trace/${AI_TRACE}`]],
    task: [made.task.id, ['task/ID/dashboard', 'task/ID/entity/send-invoices', 'task/ID/run/run-1']],
    web: [made.web.id, ['web/ID/stats', 'web/ID/events', 'web/ID/realtime', 'web/ID/funnels', `web/ID/funnels/${funnel._id}/analyze`, 'web/ID/annotations', 'web/ID/retention', 'web/ID/paths']],
    vps: [made.vps.id, ['vps/ID/stats']],
    savedview: [view._id, ['views', 'views/ID', `views/widgets/${widget._id}/data`]],
  };
  const ids: string[] = [];
  let previous = '';
  let visits = 0;
  for (const [scopeType, [scopeId, paths]] of Object.entries(pages)) {
    const { share } = await t.post('/api/shares', { scopeType, scopeId, label: `public ${scopeType}`, defaultRange: '1h' }, { outsider: true });
    ids.push(share.id);
    const base = `/api/public/shares/${share.url.split('/').pop()}`;
    await t.get(base, { as: 'none' });
    for (const path of paths) await t.get(`${base}/${path.replace('ID', scopeId)}${path.includes('?') ? '&' : '?'}range=1h`, { as: 'none' });
    // A link opens nothing but what it was made for
    if (previous) await t.get(`${base}/${previous}`, { as: 'none', expect: 403 });
    visits += 1 + paths.length + (previous ? 1 : 0);
    previous = paths[0].replace('ID', scopeId);
  }
  // Visits are counted after the answer was sent
  await t.get('/api/shares', { until: ({ shares }) => shares.reduce((sum: number, { accessCount }: any) => sum + accessCount, 0) === visits });
  await t.get(`/api/shares?scopeType=apm&scopeId=${made.apm.id}`);
  await t.patch(`/api/shares/${ids[0]}`, { label: 'alice link', timeRangeMode: 'flexible' });
  await t.delete(`/api/shares/${ids[0]}`);
  await t.get('/api/shares?includeRevoked=true');
  await t.get(`/api/public/shares/${'x'.repeat(43)}`, { as: 'none', expect: 404 });
};

export const mcp = async (t: Client) => {
  const made = await makeEverything(t);
  const { key, _id: keyId } = await t.post('/api/mcp/keys', { name: 'alice agent' });
  const call = async (method: string, params: object, headers: Record<string, string> = { 'x-mcp-api-key': key }, expect?: number) => t.post('/api/mcp', { jsonrpc: '2.0', id: 1, method, params }, {
    as: 'none', headers: { accept: 'application/json, text/event-stream', ...headers }, expect, note: (params as { name?: string }).name ?? method,
    // The operations running in the test database itself, and a counter that is saved every 10 seconds
    mask: ['operations', 'currentMonthBytes'],
  });
  await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'contract', version: '1' } });
  const { result: { tools } } = await call('tools/list', {});

  const { errors } = await t.get('/api/errors?range=1h');
  const { logs } = await t.get('/api/logs?range=1h&limit=1');
  const { policy } = await t.post('/api/alerts/policies', { name: 'alice policy', destinations: [] });
  const { condition } = await t.post('/api/alerts/conditions', { policyId: policy._id, name: 'alice errors', target: 'apm', query: { status: 500 }, threshold: { operator: 'gt', value: 0, windowMins: 60 } });
  const incident = await seedIncident(t.owner, policy._id, condition._id, 1);
  const { view } = await t.post('/api/views', { name: 'alice view' });
  const { widget } = await t.post('/api/views/widgets', { viewId: view._id, name: 'alice errors', target: 'apm', query: { status: 500 }, visualization: 'table', config: {} });
  await t.payment('payment.succeeded', { payment_id: 'payment-mcp', total_amount: 4900, currency: 'USD', invoice_url: 'https://pay.example.com/1', created_at: '2026-03-01T00:00:00Z', metadata: { ownerId: t.owner } });

  const ids: Record<string, string> = {
    apm: made.apm.id, rum: made.rum.id, task: made.task.id, web: made.web.id, uptime: made.uptime.id, vps: made.vps.id, firebase: made.firebase.id, database: made.database.id,
    queue: made.queue.id, ai: made.ai.id, logs_get_by_id: logs[0]._id, logs_get_by_trace: made.apm.id, error: made.apm.id, alerts_get_policy_details: policy._id,
    alerts_get_incident_detail: incident, views_get_dashboard: view._id, views_get_widget_data: widget._id,
  };
  const traces: Record<string, string> = { rum: RUM_TRACE, ai: AI_TRACE };
  const values = (tool: string): Record<string, string> => {
    const [area] = tool.split('_');
    return {
      id: ids[tool] ?? ids[area], traceId: traces[area] ?? TRACE, range: '1h', taskName: 'send-invoices', runId: 'run-1', queueName: 'alice-emails', queue: 'alice-emails',
      groupId: errors[0]._id, transactionId: 'payment-mcp',
    };
  };
  for (const { name, inputSchema } of tools) {
    const args = Object.fromEntries(Object.entries(values(name)).filter(([key]) => inputSchema.properties?.[key]));
    const { result } = await call('tools/call', { name, arguments: args });
    if (result.isError) t.problems.push(`MCP tool ${name}: ${result.content[0].text}`);
  }
  await call('tools/call', { name: 'apm_get_stats', arguments: { id: 'f'.repeat(24) } });
  await call('tools/list', {}, { 'x-mcp-api-key': 'wrong' }, 403);
  await t.get('/api/mcp/keys', { until: used });
  await t.get('/api/mcp/usage?range=1h', { until: ({ totalQueries }) => totalQueries >= tools.length });
  await t.delete(`/api/mcp/keys/${keyId}`);
  await call('tools/list', {}, undefined, 403);
};

export const data = async (t: Client) => {
  const made = await makeEverything(t);
  const config = await t.get('/api/data/export/config');
  await t.post('/api/data/import/config/preview?strategy=skip', config);
  await t.post('/api/data/import/config?strategy=skip', config);
  await t.post('/api/data/import/config', { ...config, checksum: 'wrong' }, { expect: 400 });
  await t.send('GET', '/api/apm/list');

  const types = ['apm-traces', 'apm-metrics', 'rum-traces', 'rum-metrics', 'task-runs', 'task-metrics', 'task-signatures', 'db-metrics', 'queue-metrics', 'web-events', 'web-event-data', 'web-metrics', 'vps-runs', 'monitor-runs', 'logs', 'error-groups', 'error-events', 'runtime-metrics', 'ai-traces', 'ai-generations', 'ai-metrics', 'ai-scores'];
  const timeRange = { start: ago(180), end: ago(-1) };
  await t.post('/api/data/export/telemetry', { types, timeRange });
  await t.post('/api/data/export/telemetry', { types, timeRange }, { as: 'outsider' });
  await t.post('/api/data/export/telemetry', { types: ['users'], timeRange }, { expect: 400 });
  await t.post('/api/data/import/telemetry', { serviceMapping: {}, records: [
    { _type: 'logs', level: 'info', message: 'alice imported', attributes: {}, timestamp: ago(60) },
    { _type: 'apm-traces', _serviceId: made.apm.id, _serviceName: 'alice api', traceId: '8'.repeat(32), method: 'GET', route: '/imported', path: '/imported', status: 200, duration: 5, spans: [], timestamp: ago(60) },
  ] });
  await t.get('/api/logs?range=3h&search=imported');
};
