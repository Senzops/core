// One monitored thing of every kind, with telemetry sent the way agents and SDKs send it.
import { generateKeyPairSync } from 'crypto';
import { ago, type Client } from './client';

export const TRACE = 'a'.repeat(32);
export const RUM_TRACE = 'b'.repeat(32);
export const AI_TRACE = 'c'.repeat(32);
export const RANGE = `start=${ago(180)}&end=${ago(0)}`;

export const vpsStats = (minutes: number, cpu: number) => ({ metrics: {
  os: { platform: 'linux', distro: 'Ubuntu', release: '24.04', hostname: 'alice-host', arch: 'x64' },
  cpu: { usagePercent: cpu, cores: 4 }, memory: { total: 8e9, used: 4e9, usagePercent: 50 },
  disk: [{ total: 1e11, used: 4e10, usagePercent: 40, name: '/dev/sda1' }], hardware: { temperature: 55, powerDraw: 30 },
  gpus: [{ id: '0', model: 'T4', utilization: 10, temperature: 40, powerDraw: 20, vramUsed: 1, vramTotal: 16 }],
  network: { bytesRecvSec: 1000, bytesSentSec: 500, latencyMs: null }, processes: { total: 100, running: 2, blocked: 0, sleeping: 98 },
  docker: [{ name: 'alice-container', state: 'running', cpuPercent: 3, memoryUsage: 1e8 }],
  nginx: { activeConnections: 5, accepts: 10, handled: 10, requests: 20, reading: 0, writing: 1, waiting: 4, reqPerSec: 2 },
  uptimeSeconds: 86_400, timestamp: ago(minutes),
} });

export const log = (level: string, message: string, minutes: number, extra = {}) =>
  ({ level, message, attributes: { region: 'eu', attempt: 2 }, timestamp: ago(minutes), ...extra });

export const makeVps = async (t: Client) => {
  const { vpsId: id, apiKey } = await t.post('/api/vps/register', { name: 'alice server' });
  for (const [minutes, cpu] of [[50, 20], [30, 40]]) await t.ingest('/api/ingest/stats', { 'x-vps-id': id, 'x-api-key': apiKey }, vpsStats(minutes, cpu));
  return { id, apiKey };
};

const visit = (webId: string, extra: Record<string, unknown>) => ({
  webId, visitorId: 'visitor-1', sessionId: 'session-1', type: 'pageview', url: 'https://alice.example.com/', path: '/', title: 'Home',
  referrer: 'https://www.google.com/', width: 1920, height: 1080, language: 'en-US', timezone: 'Europe/Berlin', ...extra,
});

export const makeWebsite = async (t: Client) => {
  const { webId: id } = await t.post('/api/web/register', { name: 'alice site', domain: 'alice.example.com' });
  const browser = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', 'x-forwarded-for': '8.8.8.8' };
  for (const event of [
    visit(id, {}),
    visit(id, { path: '/pricing', url: 'https://alice.example.com/pricing?utm_source=mail', title: 'Pricing' }),
    visit(id, { type: 'event', eventName: 'signup', props: { plan: 'pro', seats: 3 } }),
    visit(id, { type: 'event', eventName: 'signup', props: { plan: 'pro' } }),
    visit(id, { type: 'ping', duration: 30 }),
    ...['2', '3', '4'].map((n) => visit(id, { visitorId: `visitor-${n}`, sessionId: `session-${n}`, referrer: 'Direct' })),
  ]) await t.ingest('/api/ingest/web', browser, event);
  return { id, browser };
};

export const makeApm = async (t: Client) => {
  const { serviceId: id, apiKey } = await t.post('/api/apm/register', { name: 'alice api', framework: 'express' });
  const trace = (traceId: string, route: string, status: number, duration: number, minutes: number, extra = {}) => ({
    traceId, method: 'GET', route, path: route.replace(':id', '7'), status, duration, ip: '8.8.8.8', userAgent: 'curl/8.0', timestamp: ago(minutes), ...extra,
  });
  await t.ingest('/api/ingest/apm', { 'x-service-api-key': apiKey }, {
    traces: [
      trace(TRACE, '/orders/:id', 200, 120, 40, { spans: [
        { spanId: '1'.repeat(16), name: 'SELECT orders', type: 'db', startTime: 5, duration: 60, status: 200, meta: { system: 'postgresql', statement: 'SELECT 1' } },
        { spanId: '2'.repeat(16), parentSpanId: '1'.repeat(16), name: 'GET stripe', type: 'http', startTime: 70, duration: 30, status: 200, meta: {} },
      ] }),
      trace('d'.repeat(32), '/orders/:id', 500, 300, 35, { error: { name: 'TypeError', message: 'alice failed', stack: 'TypeError: alice failed\n    at pay (/app/pay.js:3:7)' } }),
      ...[60, 80].map((duration, i) => trace(String(i).repeat(32), '/orders/:id', 200, duration, 38)),
      ...[2, 3].map((duration, i) => trace(String(i + 2).repeat(32), '/health', 200, duration, 20)),
    ],
    errors: [{ errorClass: 'TypeError', message: 'alice failed', stackTrace: 'TypeError: alice failed\n    at pay (/app/pay.js:3:7)', traceId: TRACE, context: { user: 7 }, timestamp: ago(35) }],
    logs: [log('error', 'alice could not pay', 35, { traceId: TRACE })],
    runtimeMetrics: [45, 30].map((minutes) => ({ timestamp: ago(minutes), metrics: {
      eventLoop: { lagMs: 3, lagP50Ms: 2, lagP99Ms: 9, utilizationPercent: 20 },
      gc: { totalDurationMs: 5, totalCount: 3, majorCount: 1, minorCount: 2, incrementalCount: 0, weakCallbackCount: 0 },
      memory: { heapUsedBytes: 5e7, heapTotalBytes: 1e8, externalBytes: 1e6, arrayBuffersBytes: 1e5, rssBytes: 2e8, heapUsedPercent: 50 },
      process: { activeHandles: 5, activeRequests: 1, cpuUserUs: 1000, cpuSystemUs: 500, uptimeSeconds: 3600 },
    } })),
  });
  return { id, apiKey };
};

export const makeTask = async (t: Client) => {
  const { serviceId: id, apiKey } = await t.post('/api/task/register', { name: 'alice jobs' });
  const run = (runId: string, status: string, duration: number, minutes: number, extra = {}) => ({
    runId, taskName: 'send-invoices', taskType: 'queue', status, duration, queueDelay: 15, attempts: 1, triggerTraceId: TRACE,
    metadata: { queueName: 'alice-emails' }, resourceMetrics: { memoryDeltaBytes: 1000, cpuUserUs: 200, cpuSystemUs: 100 }, timestamp: ago(minutes), ...extra,
  });
  await t.ingest('/api/ingest/task', { 'x-service-api-key': apiKey }, {
    runs: [run('run-1', 'success', 900, 50, { spans: [{ spanId: '3'.repeat(16), name: 'render', type: 'function', startTime: 0, duration: 400 }] }), run('run-2', 'failed', 100, 25, { attempts: 3, isDeadLetter: true })],
    errors: [{ errorClass: 'MailError', message: 'alice mailbox full', stackTrace: 'MailError: alice mailbox full\n    at send (/app/mail.js:9:1)', runId: 'run-2', timestamp: ago(25) }],
    logs: [log('warn', 'alice retried', 25, { runId: 'run-2' })],
  });
  return { id, apiKey };
};

export const makeRum = async (t: Client) => {
  const { serviceId: id, apiKey } = await t.post('/api/rum/register', { name: 'alice shop', domains: 'alice.example.com' });
  const headers = { 'x-service-api-key': apiKey, origin: 'https://alice.example.com', 'x-forwarded-for': '8.8.8.8' };
  const view = (traceId: string, traceType: string, path: string, lcp: number, minutes: number) => ({
    traceId, sessionId: 'rum-session-1', traceType, url: `https://alice.example.com${path}`, path, vitals: { lcp, inp: 120, cls: 0.05, fcp: 900 },
    timings: { dns: 5, tcp: 10, ssl: 12, ttfb: 150, domInteractive: 700, domComplete: 1500 }, frustration: { rageClicks: 1, deadClicks: 0, errorCount: 1 },
    connectionType: '4g', deviceMemory: 8, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
    spans: [{ spanId: '4'.repeat(16), name: 'GET /api/cart', type: 'fetch', method: 'GET', status: 200, size: 512, startTime: 100, duration: 80, meta: {} }], duration: 1500, timestamp: ago(minutes),
  });
  await t.ingest('/api/ingest/rum', headers, {
    traces: [view(RUM_TRACE, 'initial_load', '/', 2100, 45), view('f'.repeat(32), 'route_change', '/cart', 3900, 40)],
    errors: [{ errorClass: 'ReferenceError', message: 'alice is not defined', stackTrace: 'ReferenceError: alice is not defined\n    at buy (https://alice.example.com/app.js:1:1)', traceId: RUM_TRACE, timestamp: ago(44) }],
    logs: [log('info', 'alice clicked', 43, { traceId: RUM_TRACE })],
  });
  return { id, apiKey, headers };
};

export const makeAi = async (t: Client) => {
  const source = await t.post('/api/ai/observability/register', { name: 'alice assistant', settings: { captureContent: true, maskingRules: ['ssn'] } });
  const id = source.sourceId;
  const generation = (generationId: string, type: string, extra = {}) => ({
    traceId: AI_TRACE, generationId, type, name: `${type} step`, provider: 'openai', operation: 'chat', requestModel: 'gpt-4o-mini', responseModel: 'gpt-4o-mini',
    tokensIn: 1000, tokensOut: 200, startTime: 10, latencyMs: 800, timeToFirstTokenMs: 200, streaming: true, finishReason: 'stop', timestamp: ago(30), ...extra,
  });
  await t.ingest('/api/ingest/ai', { 'x-service-api-key': source.apiKey }, {
    aiTraces: [{ traceId: AI_TRACE, apmTraceId: TRACE, sessionId: 'chat-1', userId: 'customer-1', name: 'alice question', tags: ['support'], latencyMs: 1200, timestamp: ago(30) }],
    aiGenerations: [
      generation('generation-1', 'generation', { input: [{ role: 'user', content: 'hello' }], output: 'hi', agent: { name: 'support', step: 1 } }),
      generation('generation-2', 'tool', { parentGenerationId: 'generation-1', tokensIn: 0, tokensOut: 0, tool: { name: 'lookup', args: { ssn: '1' }, result: 'ok' }, depth: 1 }),
      generation('generation-3', 'generation', { status: 'error', statusCode: 429, errorType: 'RateLimit', errorMessage: 'alice was too fast' }),
    ],
    aiScores: [{ traceId: AI_TRACE, generationId: 'generation-1', name: 'helpful', value: 0.9, timestamp: ago(29) }],
  });
  return { id, apiKey: source.apiKey };
};

export const makeLogs = async (t: Client) => {
  const { key, record } = await t.post('/api/logs/keys', { name: 'alice log key' });
  await t.ingest('/api/ingest/logs', { 'x-log-api-key': key }, [log('info', 'alice started', 50), log('error', 'alice crashed', 45), log('error', 'alice gave up', 46), log('info', 'alice restarted', 44)]);
  return { id: record.id, key };
};

export const makeUptime = async (t: Client) => {
  const answer = await t.post('/api/uptime/register', { name: 'alice site check', url: 'https://alice.example.com/', interval: '5', headers: { 'x-check': '1' } });
  return { id: answer._id };
};

export const makeDatabase = async (t: Client) => {
  const answer = await t.post('/api/database/register', { name: 'alice db', type: 'mongodb', uri: t.stack.mongoUri, interval: 5 });
  return { id: answer.dbId };
};

export const makeQueue = async (t: Client) => {
  const answer = await t.post('/api/queue/register', { name: 'alice queue', system: 'bullmq', mode: 'collector', interval: 1 });
  const sample = { queueName: 'alice-emails', depth: { waiting: 5, active: 1, delayed: 2 }, pending: 8, dlqDepth: 1, completed: 100, oldestWaitingAgeMs: 3000, consumerCount: 2, completedRate: 1.5, failedRate: 0.1, processedTotal: 100 };
  await t.post('/api/ingest/queue', { samples: [sample], version: '7.2', discovered: 1, truncated: false }, { as: 'none', headers: { 'x-service-api-key': answer.apiKey } });
  // Saved without a queue, after the answer
  await t.get('/api/queue/list', { until: ([source]) => source.status === 'online' });
  return { id: answer.sourceId, apiKey: answer.apiKey };
};

export const makeFirebase = async (t: Client) => {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const serviceAccount = JSON.stringify({ type: 'service_account', project_id: 'alice-app', private_key_id: '1', private_key: privateKey, client_email: 'alice@alice-app.iam.gserviceaccount.com', client_id: '1', token_uri: 'https://oauth2.googleapis.com/token' });
  const answer = await t.post('/api/firebase/register', { name: 'alice firebase', serviceAccount, interval: 15 });
  return { id: answer.serviceId, serviceAccount };
};
