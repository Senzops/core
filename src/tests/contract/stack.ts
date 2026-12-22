// Starts MongoDB, Redis, a stand-in for outside services, the server and the
// queue consumers. Everything listens on this machine only and is removed on exit.
import { execFileSync, spawn, type ChildProcess } from 'child_process';
import { generateKeyPairSync } from 'crypto';
import fs from 'fs';
import http from 'http';
import net from 'net';
import path from 'path';

export const NOW = Date.parse('2026-03-10T12:30:00.000Z');

/** The backend under test. Another checkout can be given, to record how an older version answered. */
export const ROOT = path.resolve(process.env.CONTRACT_ROOT || path.join(__dirname, '../../..'));
const DOCKER = [
  'docker',
  path.join(process.env.LOCALAPPDATA ?? '', 'Programs/DockerDesktop/resources/bin/docker.exe'),
  path.join(process.env.ProgramFiles ?? '', 'Docker/Docker/resources/bin/docker.exe'),
].find((command) => {
  try { execFileSync(command, ['version'], { stdio: 'ignore', timeout: 20_000 }); return true; } catch { return false; }
});

export class NoDockerError extends Error {}
class StoppedError extends Error {}

const docker = (...args: string[]) => execFileSync(DOCKER!, args, { encoding: 'utf8' }).trim();

const freePort = () => new Promise<number>((resolve) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as net.AddressInfo;
    probe.close(() => resolve(port));
  });
});

export const until = async (what: string, check: () => Promise<unknown> | unknown, seconds = 60) => {
  const deadline = Date.now() + seconds * 1000;
  while (!(await Promise.resolve().then(check).catch((error) => {
    if (error instanceof StoppedError) throw error;
    return false;
  }))) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
};

export interface Stack {
  baseUrl: string;
  mongoUri: string;
  redisUrl: string;
  /** Requests the server sent to other services, oldest first. */
  outgoing: { method: string; url: string; body: any }[];
  /** Connections the server tried to open to other machines. */
  blocked: string[];
}

const children: ChildProcess[] = [];
const containers: string[] = [];
let outside: http.Server | undefined;

export const stop = () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  outside?.close();
  for (const name of containers.splice(0)) {
    try { docker('rm', '-f', name); } catch { /* already gone */ }
  }
};

interface Settings {
  /** The clock runs, starting at NOW, instead of following the requests. */
  clockRuns?: boolean;
  mongoMemory?: string;
}

export const start = async (log: fs.WriteStream, { clockRuns = false, mongoMemory = '768m' }: Settings = {}): Promise<Stack> => {
  if (!DOCKER) throw new NoDockerError('Docker is not running');

  const run = (image: string, containerPort: number, args: string[], command: string[]) => {
    const name = `senzor-contract-${process.pid}-${containers.length}`;
    containers.push(name);
    docker('run', '-d', '--rm', '--name', name, '-p', `127.0.0.1::${containerPort}`, ...args, image, ...command);
    return Number(docker('port', name, String(containerPort)).split(':').pop());
  };
  const mongoPort = run('mongo:7.0', 27017, ['--memory', mongoMemory, '--tmpfs', '/data/db'], ['--setParameter', 'ttlMonitorEnabled=false']);
  const redisPort = run('redis:7-alpine', 6379, ['--memory', '128m'], ['redis-server', '--save', '', '--appendonly', 'no']);

  const stack: Stack = {
    baseUrl: '', outgoing: [], blocked: [],
    mongoUri: `mongodb://127.0.0.1:${mongoPort}/contract`, redisUrl: `redis://127.0.0.1:${redisPort}`,
  };

  // Firebase, Resend and the payment providers
  outside = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const url = String(req.headers['x-original-url'] ?? req.url);
      const body = raw.startsWith('{') ? JSON.parse(raw) : raw;
      const send = (value: unknown) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
      if (url.includes('accounts:lookup')) return send({ users: body.localId.map((localId: string) => ({ localId, validSince: '0' })) });
      if (url.includes('accounts:update')) return send({ localId: body.localId });
      if (!url.includes('identitytoolkit')) stack.outgoing.push({ method: req.method!, url, body });
      send({ id: 'outside-1', checkout_url: 'https://pay.example.com/checkout' });
    });
  });
  await new Promise<void>((resolve) => { outside!.listen(0, '127.0.0.1', resolve); });
  const outsidePort = (outside.address() as net.AddressInfo).port;
  const serverPort = await freePort();
  stack.baseUrl = `http://127.0.0.1:${serverPort}`;

  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  // Built from scratch, so that nothing of the developer's own setup is used
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP,
    TZ: 'UTC', NODE_ENV: 'production', PORT: String(serverPort),
    MONGO_URI: stack.mongoUri, REDIS_QUEUE_URL: stack.redisUrl,
    ENCRYPTION_KEY: 'c'.repeat(32), OTP_PEPPER: 'contract', FRONTEND_URL: 'https://app.example.com',
    FIREBASE_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'contract', client_email: 'contract@example.com', private_key: privateKey }),
    FIREBASE_AUTH_EMULATOR_HOST: `127.0.0.1:${outsidePort}`,
    RESEND_API_KEY: 're_contract', RESEND_FROM_EMAIL: 'contract@example.com', RESEND_BASE_URL: `http://127.0.0.1:${outsidePort}`,
    DODO_API_KEY: 'contract', DODO_WEBHOOK_SECRET: 'whsec_Y29udHJhY3Q=', DODO_ENV: 'test',
    PADDLE_API_KEY: 'contract', PADDLE_WEBHOOK_SECRET: 'contract', PADDLE_ENV: 'sandbox',
    CONTRACT_NOW: String(NOW), ...(clockRuns && { CONTRACT_CLOCK_STARTED: String(Date.now()) }), CONTRACT_OUTSIDE: `http://127.0.0.1:${outsidePort}`,
    CONTRACT_PORTS: [mongoPort, redisPort, outsidePort, serverPort].join(','),
  } as unknown as NodeJS.ProcessEnv;

  const launch = (file: string) => {
    const child = spawn(process.execPath, ['--require', 'ts-node/register/transpile-only', '--require', path.join(__dirname, 'preload.ts'), file], { cwd: ROOT, env });
    children.push(child);
    let output = '';
    const read = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      log.write(text);
      stack.blocked.push(...[...text.matchAll(/CONTRACT blocked a connection to (\S+)/g)].map((match) => match[1]));
    };
    child.stdout.on('data', read);
    child.stderr.on('data', read);
    return { has: (text: string) => {
      if (child.exitCode !== null) throw new StoppedError(`${file} stopped:\n${output.slice(-2000)}`);
      return output.includes(text);
    } };
  };
  await until('MongoDB', () => { docker('exec', containers[0], 'mongosh', '--quiet', '--eval', 'db.version()'); return true; });
  const server = launch('src/server/index.ts');
  const consumers = launch(path.join(__dirname, 'consumers.ts'));
  await until('the server', () => server.has('') && fetch(`${stack.baseUrl}/health`).then((response) => response.ok));
  await until('the queue consumers', () => consumers.has('CONTRACT consumers ready'));
  return stack;
};
