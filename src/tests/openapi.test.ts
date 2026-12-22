import test, { before, after, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import dashboardSpec from '../openapi/dashboard.json';
import publicSpec from '../openapi/public.json';
import { DIMENSIONS, PUBLIC_ROUTES } from '../openapi/describe';
import { buildDashboardSpec, buildPublicSpec, listDashboardRoutes, listRoutes, loadApp } from '../openapi/generate';

const PUBLIC_PREFIXES = ['/api/ingest/', '/api/otlp/', '/api/v1/'];
const isPublic = (route: string) => PUBLIC_PREFIXES.some((prefix) => route.split(' ')[1].startsWith(prefix));

let app: any;
let server: Server;
let base: string;

before(async () => {
  app = await loadApp();
  server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => { server.closeAllConnections(); server.close(); });
afterEach(() => mock.restoreAll());

test('the committed specs are up to date (npm run openapi)', () => {
  assert.deepEqual(publicSpec, buildPublicSpec());
  assert.deepEqual(dashboardSpec, buildDashboardSpec(app));
});

test('every public route is documented, and nothing else', () => {
  const routes = listRoutes(app).map((route) => route.key);
  assert.ok(routes.includes('GET /health') && routes.includes('GET /api/vps/:id/stats'), 'route listing is broken');
  assert.deepEqual(Object.keys(PUBLIC_ROUTES).sort(), routes.filter(isPublic).sort());
});

test('the public spec reveals nothing internal', () => {
  const text = JSON.stringify(publicSpec);
  for (const secret of ['ownerId', 'x-demo-mode', 'szw_', 'sz_', 'apiKeyHash']) assert.ok(!text.includes(secret), secret);
});

// Sends real requests through the real middleware. Only the database is replaced.
test('answers have the documented status and shape', async () => {
  const { Subscription } = await import('../models/Subscription');
  const { ApmService } = await import('../models/Apm');
  const { TaskService } = await import('../models/Task');
  const { RumService } = await import('../models/Rum');
  const { AiSource } = await import('../models/Ai');
  const { QueueSource } = await import('../models/Queue');
  const { LogApiKey } = await import('../models/Log');
  const { Vps } = await import('../models/Vps');
  const { SourceMap } = await import('../models/SourceMap');
  const { WebApiKey, WebEvent, WebMetric, Website } = await import('../models/Web');

  const ID = '64b00000000000000000000a';
  const query = (value: any): any => {
    const chain: any = { then: (ok: any, fail: any) => Promise.resolve(value).then(ok, fail), catch: () => chain };
    for (const name of ['select', 'lean', 'sort', 'limit']) chain[name] = () => chain;
    return chain;
  };
  const doc = { _id: ID, webId: ID, ownerId: 'alice', apiKey: 'key', name: 'n', domains: ['*'] };
  const stub = (model: any, method: string, value: any) => mock.method(model, method, () => query(value));
  let plan: any = { planId: 'pro', status: 'active', currentMonthBytes: 0 };
  mock.method(Subscription as any, 'findOne', () => query(plan));
  const services: any[] = [ApmService, TaskService, RumService, AiSource, QueueSource, LogApiKey, Vps];
  for (const model of services) {
    mock.method(model, 'findOne', (filter: any) => query(JSON.stringify(filter).includes('unknown') ? null : doc));
  }
  mock.method(WebApiKey as any, 'findOne', () => query(doc));
  stub(WebApiKey, 'updateOne', {});
  stub(LogApiKey, 'updateOne', {});
  stub(Website, 'findById', doc);
  stub(Website, 'findOne', doc);
  stub(SourceMap, 'findOneAndUpdate', doc);
  stub(SourceMap, 'countDocuments', 1);
  stub(WebEvent, 'distinct', ['v']);
  let rows: any[] = [];
  mock.method(WebEvent as any, 'aggregate', async () => rows);
  mock.method(WebMetric as any, 'aggregate', async () => [{ name: 'a', count: 2 }]);

  const check = async (route: string, status: number, { url = '', headers = {}, body }: { url?: string; headers?: any; body?: any } = {}) => {
    const [method, path] = route.split(' ');
    const response = await fetch(base + path + url, {
      method,
      headers: { ...(method === 'POST' && { 'content-type': 'application/json' }), ...headers },
      body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body ?? {})) : undefined,
    });
    const text = await response.text();
    assert.equal(response.status, status, `${route}: ${text}`);
    const reply = PUBLIC_ROUTES[route].replies[status];
    assert.ok(reply, `${route} answers ${status}, which is not documented`);
    const type = response.headers.get('content-type')!.split(';')[0];
    if (type !== 'application/json') { assert.ok(reply.text?.[type], `${route} answers ${type}`); return text; }
    const json = JSON.parse(text);
    (reply.body as any).strict().parse(json); // A field that is sent but not documented is a mistake too
    return json;
  };

  const service = { 'x-service-api-key': 'key' };
  const metrics = {
    os: { platform: 'linux', distro: 'd', hostname: 'h' }, cpu: { usagePercent: 1, cores: 1 }, memory: { total: 1, used: 1, usagePercent: 1 },
    network: { bytesRecvSec: 1, bytesSentSec: 1 }, uptimeSeconds: 1, timestamp: '2026-01-01T00:00:00Z',
  };
  const server = { 'x-vps-id': ID, 'x-api-key': 'key' };
  const visit = { webId: ID, visitorId: 'v', sessionId: 's', type: 'pageview' };
  const bearer = { authorization: 'Bearer key' };

  await check('POST /api/ingest/stats', 200, { headers: server, body: { metrics } });
  await check('POST /api/ingest/stats', 400);
  await check('POST /api/ingest/stats', 401, { headers: { ...server, 'x-api-key': 'wrong' } });
  await check('POST /api/ingest/stats', 500, { headers: server, body: { metrics: {} } });
  await check('POST /api/ingest/web', 200, { body: visit });
  await check('POST /api/ingest/web', 400, { body: { webId: ID } });
  await check('POST /api/ingest/web', 401);
  for (const kind of ['apm', 'task', 'ai', 'rum']) {
    await check(`POST /api/ingest/${kind}`, 202, { headers: service });
    await check(`POST /api/ingest/${kind}`, 400, { headers: service, body: { logs: 1 } });
    await check(`POST /api/ingest/${kind}`, 401, { headers: { 'x-service-api-key': 'unknown' } });
  }
  await check('POST /api/ingest/apm', 202, { headers: service, body: [] });
  await check('POST /api/ingest/apm', 500, { headers: service, body: '{' });
  await check('POST /api/ingest/rum', 400, { headers: { ...service, origin: 'null' } });
  doc.domains = ['shop.example'];
  await check('POST /api/ingest/rum', 403, { headers: { ...service, origin: 'https://other.example' } });
  await check('POST /api/ingest/queue', 202, { headers: service, body: { samples: [] } });
  await check('POST /api/ingest/queue', 400, { headers: service });
  // The documented 1 MB limit is the real one, whatever the route asks for
  await check('POST /api/ingest/queue', 500, { headers: service, body: { samples: [], version: 'x'.repeat(1_100_000) } });
  await check('POST /api/ingest/rum/sourcemap', 201, { headers: service, body: { fileName: 'a.js', sourceMap: {} } });
  await check('POST /api/ingest/rum/sourcemap', 400, { headers: service });
  await check('POST /api/ingest/rum/sourcemap', 401);
  await check('POST /api/ingest/rum/sourcemap', 403, { headers: { 'x-service-api-key': 'unknown' } });
  await check('POST /api/ingest/logs', 202, { headers: { 'x-log-api-key': 'key' }, body: { message: 'm' } });
  const lines = await check('POST /api/ingest/logs', 202, {
    headers: { 'x-log-api-key': 'key', 'content-type': 'application/x-ndjson' }, body: '{"message":"a"}\n{"message":"b"}',
  });
  assert.equal(lines.queuedLogs, 2);
  const many = await check('POST /api/ingest/logs', 202, {
    headers: { 'x-log-api-key': 'key', 'content-type': 'application/x-ndjson' }, body: `broken\n${'{"level":"info"}\n'.repeat(6000)}`,
  });
  assert.deepEqual([many.queuedLogs, many.dropped], [2000, 3000]);
  await check('POST /api/ingest/logs', 400, { headers: { 'x-log-api-key': 'key' }, body: [] });

  for (const [kind, field] of [['traces', 'resourceSpans'], ['logs', 'resourceLogs']]) {
    const route = `POST /api/otlp/v1/${kind}`;
    await check(route, 202, { headers: bearer, body: { [field]: [] } });
    await check(route, 400, { headers: bearer });
    await check(route, 401);
    await check(route, 403, { headers: { authorization: 'Bearer unknown' } });
  }

  rows = [{ totalPageViews: 1, bounceRate: 0, avgDuration: 1 }];
  await check('GET /api/v1/web/overview', 200, { headers: bearer });
  rows = [{ time: '2026-01-01', views: 1, visitors: 1 }];
  await check('GET /api/v1/web/timeseries', 200, { headers: { 'x-api-key': 'key' } });
  await check('GET /api/v1/web/breakdown', 200, { headers: bearer, url: '?dimension=path' });
  await check('GET /api/v1/web/events', 200, { headers: bearer, url: '?limit=5' });
  for (const [name, url] of [['timeseries', '?'], ['breakdown', '?dimension=path&'], ['events', '?']]) {
    const route = `GET /api/v1/web/${name}`;
    const csv = await check(route, 200, { headers: bearer, url: `${url}format=csv` });
    assert.equal(csv.split(/\r?\n/)[0], PUBLIC_ROUTES[route].replies[200].text!['text/csv']);
    await check(route, 400, { headers: bearer, url: `${url}range=1y` });
    await check(route, 401);
  }
  assert.deepEqual((await check('GET /api/v1/web/breakdown', 400, { headers: bearer })).validDimensions, [...DIMENSIONS]);

  plan = null;
  await check('POST /api/ingest/apm', 402, { headers: service });
  plan = { planId: 'pro', status: 'active', currentMonthBytes: Number.MAX_SAFE_INTEGER };
  assert.equal((await check('POST /api/ingest/apm', 402, { headers: service })).code, 'QUOTA_EXCEEDED');
});

test('/docs works on its own and changes no other response', async () => {
  const page = await fetch(`${base}/docs`);
  assert.equal(page.status, 200);
  const files = [...(await page.text()).matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(files.length, 4);
  for (const file of files) assert.equal((await fetch(base + file)).status, 200, file);
  assert.deepEqual(await (await fetch(`${base}/docs/openapi.json`)).json(), publicSpec);
  assert.deepEqual(await (await fetch(`${base}/docs/dashboard.json`)).json(), dashboardSpec);

  const docsPolicy = page.headers.get('content-security-policy')!;
  assert.match(docsPolicy, /script-src 'self'(;|$)/);
  assert.doesNotMatch(docsPolicy, /upgrade-insecure-requests|https?:/);
  const health = await fetch(`${base}/health`);
  assert.equal(await health.text(), 'Senzor Core: Online');
  assert.match(health.headers.get('content-security-policy')!, /upgrade-insecure-requests/);
});

test('the dashboard spec says correctly which routes need a login', async () => {
  const { DashboardShare } = await import('../models/DashboardShare');
  const none: any = { select: () => none, lean: async () => null, then: (ok: any) => ok(null) };
  mock.method(DashboardShare as any, 'findOne', () => none);
  const routes = listDashboardRoutes(app);
  assert.ok(routes.length > 200);
  for (const { key, url, needsLogin } of routes) {
    const response = await fetch(base + url.replace(/:\w+/g, '64b00000000000000000000a'), { method: key.split(' ')[0] })
      .catch((error) => { throw new Error(`${key}: ${error.cause}`); });
    await response.arrayBuffer();
    assert.equal(response.status === 401, needsLogin, `${key} answers ${response.status}`);
  }
});

test('an invitation can be read before signing in', async () => {
  const { Organization, OrganizationInvitation } = await import('../models/Organization');
  const answer = (value: unknown) => { const query: any = { select: () => query, lean: async () => value }; return query; };
  const invitation = { email: 'a@example.com', role: 'member', orgId: 'o1', expiresAt: new Date(Date.now() + 60_000) };
  const lookup = mock.method(OrganizationInvitation as any, 'findOne', () => answer(invitation));
  mock.method(Organization as any, 'findById', () => answer({ name: 'Acme', slug: 'acme' }));
  const url = `${base}/api/org/invitations/details`;

  const found = await fetch(`${url}?token=abc`);
  assert.equal(found.status, 200);
  assert.deepEqual((await found.json() as any).organization, { name: 'Acme', slug: 'acme' });
  assert.notEqual((lookup.mock.calls[0].arguments[0] as any).tokenHash, 'abc');

  assert.equal((await fetch(url)).status, 400);
  assert.equal((await fetch(`${url}?token[$ne]=x`)).status, 400);
  invitation.expiresAt = new Date(0);
  assert.equal((await fetch(`${url}?token=abc`)).status, 410);
  mock.method(OrganizationInvitation as any, 'findOne', () => answer(null));
  assert.equal((await fetch(`${url}?token=abc`)).status, 404);
});

test('every dashboard route describes its body and its successful answer', () => {
  for (const { key, url, handler } of listDashboardRoutes(app)) {
    const operation = (dashboardSpec.paths as any)[url.replace(/:(\w+)/g, '{$1}')][key.split(' ')[0].toLowerCase()];
    // Record it with a request in src/tests/contract/suites
    assert.ok(Object.keys(operation.responses).some((status) => Number(status) < 300), `${key} has no described answer`);
    if (/req\.body|rawBody/.test(handler.toString())) assert.ok(operation.requestBody, `${key} reads a body that is not described`);
  }
});

test('the dashboard spec lists the query parameters the handlers read', () => {
  const names = (path: string, method = 'get') => (dashboardSpec.paths as any)[path][method].parameters
    .filter((parameter: any) => parameter.in === 'query').map((parameter: any) => parameter.name).sort();
  assert.deepEqual(names('/api/data/import/config', 'post'), ['strategy']);
  assert.deepEqual(names('/api/shares'), ['includeRevoked', 'scopeId', 'scopeType']);
  assert.deepEqual(names('/api/logs/facets'), ['end', 'fields', 'range', 'search', 'start']); // Partly read by a helper
  for (const { key, url, handler } of listDashboardRoutes(app)) {
    if (!handler.toString().includes('req.query')) continue;
    const [method] = key.split(' ');
    assert.ok(names(url.replace(/:(\w+)/g, '{$1}'), method.toLowerCase()).length, `${key} reads a query that is not described`);
  }
});

test('an unlisted route is in the dashboard spec, MCP ones included', () => {
  const extra = express();
  extra.get('/api/mcp/new', function newRoute() {});
  extra.get('/api/mcp/sse', function transport() {});
  extra.get(/^\/other$/, function pattern() {});
  assert.deepEqual(listDashboardRoutes(extra).map((route) => route.handler.name), ['newRoute', 'pattern']);
});
