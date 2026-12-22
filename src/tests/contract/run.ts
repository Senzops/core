// Records how every route answers and compares it with the saved recordings.
//   npm run contract                      compare
//   npm run contract -- vps web           compare these suites only
//   npm run contract -- --update vps      save new recordings
import fs from 'fs';
import path from 'path';
import Redis from 'ioredis';
import { Client, type Exchange } from './client';
import { connect } from './seed';
import { NoDockerError, start, stop } from './stack';
import { suites } from './suites';

const RECORDINGS = path.join(__dirname, 'recordings');
const LOG = path.join(__dirname, '../../../node_modules/.cache/contract.log');
const LIMIT = 15;

const sameNumber = (a: number, b: number) => a === b || Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

const differences = (saved: any, now: any, at = ''): string[] => {
  if (typeof saved === 'number' && typeof now === 'number' && sameNumber(saved, now)) return [];
  if (!saved || !now || typeof saved !== 'object' || typeof now !== 'object' || Array.isArray(saved) !== Array.isArray(now)) {
    return Object.is(saved, now) ? [] : [`${at}: ${JSON.stringify(saved)?.slice(0, 150)} became ${JSON.stringify(now)?.slice(0, 150)}`];
  }
  return [...new Set([...Object.keys(saved), ...Object.keys(now)])].flatMap((key) => differences(saved[key], now[key], at ? `${at}.${key}` : key));
};

const compare = (saved: Exchange[], now: Exchange[]) => {
  for (let i = 0; i < Math.max(saved.length, now.length); i += 1) {
    // After a missing or extra request everything else would differ as well
    if (saved[i]?.request !== now[i]?.request) return [`request ${i + 1}: ${saved[i]?.request} became ${now[i]?.request}`];
  }
  return saved.flatMap((exchange, i) => differences(exchange, now[i]).map((line) => `${exchange.request}\n      ${line}`));
};

/** Routes of the API docs without a recorded success. */
const missingRoutes = (exchanges: Exchange[]) => {
  const covered = new Set(exchanges.filter(({ status }) => status < 300).map(({ route }) => route.replace(/:(\w+)/g, '{$1}').replace(/\/$/, '')));
  return ['public', 'dashboard'].flatMap((name) => {
    const spec = JSON.parse(fs.readFileSync(path.join(__dirname, `../../openapi/${name}.json`), 'utf8'));
    return Object.entries<any>(spec.paths).flatMap(([url, methods]) => Object.keys(methods).map((method) => `${method.toUpperCase()} ${url}`));
  }).filter((route) => !covered.has(route));
};

const main = async () => {
  const args = process.argv.slice(2);
  const update = args.includes('--update');
  const chosen = args.filter((arg) => !arg.startsWith('--'));
  const unknown = chosen.filter((name) => !suites[name]);
  if (unknown.length) throw new Error(`Unknown suite: ${unknown.join(', ')}. Known: ${Object.keys(suites).join(', ')}`);

  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const stack = await start(fs.createWriteStream(LOG));
  await connect(stack);
  const redis = new Redis(stack.redisUrl);
  let failed = false;
  const report = (name: string, lines: string[]) => {
    console.log(`${lines.length ? 'FAIL' : 'ok  '} ${name}`);
    lines.slice(0, LIMIT).forEach((line) => console.log(`    ${line}`));
    if (lines.length > LIMIT) console.log(`    and ${lines.length - LIMIT} more`);
    if (lines.length) failed = true;
  };

  const all: Exchange[] = [];
  for (const name of chosen.length ? chosen : Object.keys(suites)) {
    const client = new Client(name, stack, redis);
    try {
      await client.signIn(client.owner);
      await client.signIn(client.outsider);
      // The billing suite buys its own plan
      if (name !== 'billing') for (const ownerId of [client.owner, client.outsider]) await client.subscribe(ownerId);
      await suites[name](client);
    } catch (error: any) {
      client.problems.push(`stopped: ${error.stack}`);
    }
    all.push(...client.exchanges);
    const file = path.join(RECORDINGS, `${name}.json`);
    const now = JSON.stringify(client.exchanges, null, 1);
    if (client.problems.length) report(name, client.problems);
    else if (update) {
      fs.writeFileSync(file, `${now}\n`);
      console.log(`saved ${name} (${client.exchanges.length} requests)`);
    } else if (!fs.existsSync(file)) report(name, ['no recording yet: run npm run contract -- --update']);
    else report(name, compare(JSON.parse(fs.readFileSync(file, 'utf8')), JSON.parse(now)));
  }
  if (!chosen.length) report('every route is recorded', missingRoutes(all));
  report('no connections to other machines', [...new Set(stack.blocked)]);
  await redis.quit();
  if (failed) console.log(`\nServer log: ${LOG}`);
  return failed ? 1 : 0;
};

for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { stop(); process.exit(1); });
main().catch((error) => {
  console.error(error instanceof NoDockerError
    ? 'CONTRACT TESTS NOT RUN: Docker is not running. Start it, or run npm run verify:no-docker.' : error);
  return 1;
}).then((code) => { stop(); process.exit(code); });
