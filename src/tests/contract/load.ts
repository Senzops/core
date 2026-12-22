// Sends a fixed amount of telemetry as fast as the server accepts it, and counts what was stored.
//   npm run load              the amount below
//   npm run load -- 3         three times as much
// The numbers depend on the machine: compare only runs made on the same one. See docs/load-baseline.md
import { randomBytes } from 'crypto';
import fs from 'fs';
import http from 'http';
import path from 'path';
import Redis from 'ioredis';
import { ago, Client, loginToken } from './client';
import { log, RANGE } from './data';
import { connect } from './seed';
import { NoDockerError, ROOT, start, stop, until } from './stack';

const CONNECTIONS = 50;
const READS = 20;
const model = (file: string) => require(path.join(ROOT, 'src/models', file));

interface Kind {
  name: string;
  requests: number;
  path: string;
  headers: Record<string, string>;
  /** Events in one request. */
  events: number;
  body: () => unknown;
  stored: () => Promise<number>;
  /** The dashboard page that reads them. */
  read: string;
}

const agent = new http.Agent({ keepAlive: true, maxSockets: CONNECTIONS });
let sent = 0;

const request = (baseUrl: string, method: string, url: string, headers: Record<string, string>, body?: string) => new Promise<{ status: number; ms: number }>((resolve) => {
  const started = performance.now();
  const done = (status: number) => resolve({ status, ms: performance.now() - started });
  sent += 1;
  const call = http.request(baseUrl + url, {
    method, agent,
    // Rate limits count per address
    headers: { 'x-forwarded-for': `10.${(sent >> 16) & 255}.${(sent >> 8) & 255}.${sent & 255}`, ...headers, ...(body && { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) }) },
  }, (response) => { response.on('end', () => done(response.statusCode!)); response.on('error', () => done(0)); response.resume(); });
  call.on('error', () => done(0));
  call.end(body);
});

const percentile = (values: number[], share: number) => Math.round([...values].sort((a, b) => a - b)[Math.ceil(values.length * share) - 1]);
const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i));
const minutesAgo = () => Math.random() * 170;

const makeKinds = async (client: Client, scale: number): Promise<Kind[]> => {
  const { ApmTrace } = model('Apm');
  const { LogEvent } = model('Log');
  const { WebEvent } = model('Web');
  const apm = await client.post('/api/apm/register', { name: 'load', framework: 'express' });
  const { key } = await client.post('/api/logs/keys', { name: 'load' });
  const web = await client.post('/api/web/register', { name: 'load', domain: 'load.example.com' });

  return [{
    name: 'traces', requests: 1500 * scale, events: 20, path: '/api/ingest/apm', headers: { 'x-service-api-key': apm.apiKey },
    body: () => ({ errors: [], logs: [], traces: times(20, (i) => ({
      traceId: randomBytes(16).toString('hex'), method: 'GET', route: `/route/${i}`, path: `/route/${i}`, status: i ? 200 : 500, duration: 5 + Math.random() * 500,
      ip: '8.8.8.8', userAgent: 'curl/8.0', timestamp: ago(minutesAgo()),
      spans: times(5, (n) => ({ spanId: randomBytes(8).toString('hex'), name: 'SELECT orders', type: 'db', startTime: n * 10, duration: 8, status: 200, meta: { statement: 'SELECT * FROM orders WHERE id = $1' } })),
    })) }),
    stored: () => ApmTrace.countDocuments({ serviceId: apm.serviceId }),
    read: `/api/apm/${apm.serviceId}/stats?${RANGE}`,
  }, {
    name: 'logs', requests: 1000 * scale, events: 50, path: '/api/ingest/logs', headers: { 'x-log-api-key': key },
    body: () => times(50, (i) => log(i % 10 ? 'info' : 'error', `Order ${Math.random()} was handled by the payment service`, minutesAgo())),
    stored: () => LogEvent.countDocuments({ ownerId: client.owner }),
    read: `/api/logs?${RANGE}&search=payment`,
  }, {
    name: 'page views', requests: 5000 * scale, events: 1, path: '/api/ingest/web',
    headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' },
    body: () => {
      const visitor = Math.floor(Math.random() * 1000);
      return { webId: web.webId, visitorId: `visitor-${visitor}`, sessionId: `session-${visitor}`, type: 'pageview', url: 'https://load.example.com/', path: `/page/${visitor % 30}`, title: 'Page', referrer: 'https://www.google.com/', width: 1920, height: 1080, language: 'en-US', timezone: 'Europe/Berlin' };
    },
    stored: () => WebEvent.countDocuments({ webId: web.webId }),
    read: `/api/web/${web.webId}/stats?range=24h`,
  }];
};

const main = async () => {
  const scale = Number(process.argv[2] ?? 1);
  if (!(scale > 0)) throw new Error('Usage: npm run load -- <times the normal amount>');
  const stack = await start(fs.createWriteStream(path.join(__dirname, '../../../node_modules/.cache/load.log')), { clockRuns: true, mongoMemory: '2g' });
  await connect(stack);
  const redis = new Redis(stack.redisUrl);
  const client = new Client('load', stack, redis);
  await client.signIn(client.owner);
  await client.signIn(client.outsider);
  await client.subscribe(client.owner);
  const kinds = await makeKinds(client, scale);
  if (client.problems.length) throw new Error(client.problems.join('\n'));

  let failed = false;
  console.table(await (async () => {
    const rows: Record<string, Record<string, unknown>> = {};
    for (const kind of kinds) {
      const answers: { status: number; ms: number }[] = [];
      const started = performance.now();
      let next = 0;
      await Promise.all(times(CONNECTIONS, async () => {
        while (next < kind.requests) {
          next += 1;
          answers.push(await request(stack.baseUrl, 'POST', kind.path, kind.headers, JSON.stringify(kind.body())));
        }
      }));
      const answered = performance.now();
      const accepted = answers.filter(({ status }) => status >= 200 && status < 300).length * kind.events;

      // Done when everything has arrived, or nothing has changed for 10 seconds
      let stored = 0;
      let changed = performance.now();
      while (stored < accepted && performance.now() - changed < 10_000) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const count = await kind.stored();
        if (count !== stored) { stored = count; changed = performance.now(); }
      }
      if (stored !== accepted || accepted !== kind.requests * kind.events) failed = true;
      const ms = answers.map((answer) => answer.ms);
      rows[kind.name] = {
        'requests/s': Math.round(kind.requests / ((answered - started) / 1000)),
        'p50 ms': percentile(ms, 0.5), 'p99 ms': percentile(ms, 0.99),
        'stored events/s': Math.round(stored / ((changed - started) / 1000)),
        accepted, refused: kind.requests * kind.events - accepted, lost: accepted - stored,
      };
    }
    return rows;
  })());

  await until('the queues to empty', async () => {
    const keys = await redis.keys('{bull}:ingest.*');
    return !keys.some((key) => /:(wait|active|delayed|prioritized)$/.test(key));
  });
  console.log('Dashboard pages, one request at a time:');
  const login = { authorization: `Bearer ${loginToken(client.owner)}` };
  const pages: Record<string, Record<string, unknown>> = {};
  for (const kind of kinds) {
    const answers = [];
    for (let i = 0; i < READS; i += 1) answers.push(await request(stack.baseUrl, 'GET', kind.read, login));
    if (answers.some(({ status }) => status !== 200)) { failed = true; console.log(`${kind.read} answered ${answers.map(({ status }) => status)}`); }
    const ms = answers.map((answer) => answer.ms);
    pages[kind.name] = { 'p50 ms': percentile(ms, 0.5), 'slowest ms': percentile(ms, 1) };
  }
  console.table(pages);

  const failedJobs = (await redis.keys('{bull}:ingest.*:failed')).length;
  if (failedJobs) { failed = true; console.log('Some queue jobs failed.'); }
  await redis.quit();
  return failed ? 1 : 0;
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stop(); process.exit(1); });
main().catch((error) => {
  console.error(error instanceof NoDockerError ? 'Docker is not running.' : error);
  return 1;
}).then((code) => { stop(); process.exit(code); });
