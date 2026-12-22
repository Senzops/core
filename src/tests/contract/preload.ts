// Loaded with --require into the unmodified server and queue consumers. It takes
// the clock from the requests, keeps every connection on this machine, and reports which route
// answered, so that a recording cannot come from the wrong handler.
import http from 'http';
import net from 'net';
import path from 'path';

let now = Number(process.env.CONTRACT_NOW);
const setClock = (time: number) => { now = time; };
// The load test needs a clock that runs: queue retries wait for it
const startedAt = Number(process.env.CONTRACT_CLOCK_STARTED);
const realNow = Date.now;
const read = () => (startedAt ? Number(process.env.CONTRACT_NOW) + realNow() - startedAt : now);
const OUTSIDE = process.env.CONTRACT_OUTSIDE!;
const PORTS = new Set(process.env.CONTRACT_PORTS!.split(','));

// A proxy, because libraries check the name and the prototype of Date
globalThis.Date = new Proxy(Date, {
  construct: (target, args, self) => Reflect.construct(target, args.length ? args : [read()], self),
  apply: (target) => new target(read()).toString(),
  get: (target, key) => (key === 'now' ? read : Reflect.get(target, key)),
});

const isLocal = (host: unknown) => host === undefined || ['localhost', '127.0.0.1', '::1'].includes(String(host));

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const { host, port, path: pipe } = typeof options === 'object' ? options : { host: args[1], port: options, path: undefined };
  if (pipe || (isLocal(host) && PORTS.has(String(port)))) return (connect as any).apply(this, args);
  process.stdout.write(`CONTRACT blocked a connection to ${host}:${port}\n`);
  process.nextTick(() => this.destroy(Object.assign(new Error('Blocked by the contract tests'), { code: 'ECONNREFUSED' })));
  return this;
} as any;

const realFetch = globalThis.fetch;
globalThis.fetch = (input: any, init?: any) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (isLocal(url.hostname) && PORTS.has(url.port)) return realFetch(input, init);
  const headers = new Headers(init?.headers);
  headers.set('x-original-url', url.toString());
  return realFetch(OUTSIDE, { ...init, headers });
};

const writeHead = http.ServerResponse.prototype.writeHead;
http.ServerResponse.prototype.writeHead = function (this: any, ...args: any[]) {
  const { route, baseUrl, method } = this.req ?? {};
  if (typeof route?.path === 'string' && !this.headersSent) this.setHeader('x-contract-route', `${method} ${baseUrl}${route.path}`);
  return (writeHead as any).apply(this, args);
} as any;

const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (this: any, event: any, ...args: any[]) {
  const time = event === 'request' && args[0].headers['x-contract-time'];
  if (time) setClock(Number(time));
  return (emit as any).call(this, event, ...args);
} as any;

// The queue consumers work at the time their job was added
if (process.argv[1]?.includes('consumers')) {
  const { Worker } = require(path.join(process.cwd(), 'node_modules/bullmq'));
  const { callProcessJob } = Worker.prototype;
  Worker.prototype.callProcessJob = function (this: any, job: any, ...args: any[]) {
    setClock(job.timestamp);
    return callProcessJob.call(this, job, ...args);
  };
}
