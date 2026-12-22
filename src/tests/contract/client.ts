// Sends requests as a user of the suite's own workspace and records the answers.
import { createHmac } from 'crypto';
import Redis from 'ioredis';
import { NOW, until, type Stack } from './stack';

export interface Exchange {
  request: string;
  route: string;
  /** The JSON body that was sent. */
  sent?: unknown;
  status: number;
  /** The content type, unless it is JSON. */
  type?: string;
  body: unknown;
  /** What a user of another workspace got for the same request. */
  outsider?: { status: number; body: unknown };
  /** The status without a login. */
  anonymous?: number;
}

interface Options {
  body?: unknown;
  headers?: Record<string, string>;
  /** The expected status. Default: any 2xx. */
  expect?: number;
  /** 'none' for routes that use an API key or nothing. Default: the workspace owner. */
  as?: 'owner' | 'outsider' | 'none' | { uid: string; email?: string };
  /** Also send this as the outsider. Default: when the path names a resource, and every GET. */
  outsider?: boolean;
  /** Ask again until the answer passes. For data that is saved after the response was sent. */
  until?: (body: any) => boolean;
  /** Fields whose value depends on timing. */
  mask?: string[];
  /** Shown in the recording, for requests that share a path. */
  note?: string;
}

const base64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

/** A Firebase login, as the Firebase emulator issues them. */
export const loginToken = (uid: string, email = `${uid}@example.com`) => {
  const issued = NOW / 1000 - 60;
  return `${base64({ alg: 'none', typ: 'JWT' })}.${base64({
    iss: 'https://securetoken.google.com/contract', aud: 'contract', auth_time: issued, iat: issued, exp: issued + 86_400,
    sub: uid, user_id: uid, email, email_verified: true, firebase: { identities: {}, sign_in_provider: 'password' },
  })}.`;
};

/** `minutes` before the moment the tests run at. */
export const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

export const PRO = 'pdt_0NfOCqR7Jh4KxjWipmxdi';
export const BUSINESS = 'pdt_0NfOCpyjpqRvf5QvCdVqn';

export const subscription = (ownerId: string, productId: string) => ({
  subscription_id: `subscription-${ownerId}`, product_id: productId, customer: { customer_id: 'customer-1' }, status: 'active',
  created_at: '2026-03-01T00:00:00Z', next_billing_date: '2026-04-01T00:00:00Z', metadata: { ownerId },
});

const RANDOM: [string, RegExp][] = [
  ['uuid', /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g],
  ['hash', /(?<![0-9a-zA-Z])[0-9a-f]{64}(?![0-9a-zA-Z])/g],
  ['key', /(?<![0-9a-zA-Z])[0-9a-f]{48}(?![0-9a-zA-Z])/g],
  ['id', /(?<![0-9a-zA-Z])[0-9a-f]{24}(?![0-9a-zA-Z])/g],
  ['cursor', /eyJ[\w-]{20,}/g],
];

/** For `until`: the time a key was last used is saved after the answer was sent. */
export const used = (body: unknown) => /"lastUsedAt":"/.test(JSON.stringify(body));

let requests = 0;

export class Client {
  exchanges: Exchange[] = [];
  problems: string[] = [];
  private labels = new Map<string, string>();
  private counts: Record<string, number> = {};
  private checkedLogin = new Set<string>();
  private clock = NOW;

  constructor(public suite: string, public stack: Stack, private redis: Redis) {}

  get owner() { return `alice-${this.suite}`; }
  get outsider() { return `bob-${this.suite}`; }

  /** Gives a random value a fixed name in the recording. */
  label(value: string, kind: string) {
    if (!this.labels.has(value)) {
      this.counts[kind] = (this.counts[kind] ?? 0) + 1;
      this.labels.set(value, `<${kind}${this.counts[kind]}>`);
    }
    return value;
  }

  private normalise(text: string) {
    for (const [value, label] of this.labels) if (!RANDOM.some(([, pattern]) => value.match(pattern)?.[0] === value)) text = text.split(value).join(label);
    for (const [kind, pattern] of RANDOM) text = text.replace(pattern, (value) => this.labels.get(this.label(value, kind))!);
    // The clock moves by a millisecond per request, only to keep things in order
    return text.replace(/(T\d\d:\d\d:\d\d)\.\d{3}Z/g, '$1.000Z');
  }

  private async fetch(method: string, path: string, options: Options, token?: string) {
    requests += 1;
    const headers: Record<string, string> = {
      // Rate limits count per address
      'x-forwarded-for': `10.${(requests >> 16) & 255}.${(requests >> 8) & 255}.${requests & 255}`,
      'x-contract-time': String(++this.clock),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] ??= 'application/json';
      body = typeof options.body === 'string' ? options.body : JSON.stringify(options.body);
    }
    const response = await fetch(this.stack.baseUrl + path, { method, headers, body });
    const text = await response.text();
    const type = (response.headers.get('content-type') ?? '').split(';')[0];
    const read = (value: string) => {
      if (type === 'application/json') return JSON.parse(value);
      if (type === 'text/event-stream') return JSON.parse(value.split('data: ')[1]);
      if (type === 'application/x-ndjson') return value.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
      return value;
    };
    return {
      status: response.status, type, text, headers: response.headers, body: read(text),
      route: response.headers.get('x-contract-route') ?? '',
      recorded: () => mask(unfold(read(this.normalise(text))), ['prefix', ...(options.mask ?? [])]),
    };
  }

  /** Sends a request, records the answer and returns its body. */
  async send(method: string, path: string, options: Options = {}): Promise<any> {
    const who = options.as ?? 'owner';
    const token = who === 'none' ? undefined
      : who === 'owner' ? loginToken(this.owner)
        : who === 'outsider' ? loginToken(this.outsider) : loginToken(who.uid, who.email);
    const isRead = method === 'GET';
    const tryOutsider = who === 'owner' && (options.outsider ?? (isRead || /\/[0-9a-f]{24}/.test(path)));

    const asOutsider = async () => {
      const answer = await this.fetch(method, path, options, loginToken(this.outsider));
      if (answer.text.includes('alice')) this.problems.push(`${method} ${path}: another workspace's data was sent to an outsider`);
      if (!isRead && answer.status < 300) this.problems.push(`${method} ${path}: an outsider was allowed to do this (${answer.status})`);
      return { status: answer.status, body: answer.recorded() };
    };
    // Writes are tried by the outsider first, so that the owner's answer shows nothing was changed
    let outsider = tryOutsider && !isRead ? await asOutsider() : undefined;
    let answer = await this.fetch(method, path, options, token);
    if (options.until) {
      await until(`${method} ${path}`, async () => {
        if (options.until!(answer.body)) return true;
        answer = await this.fetch(method, path, options, token);
        return options.until!(answer.body);
      }, 20);
    }
    if (tryOutsider && isRead) outsider = await asOutsider();

    const expected = options.expect ? answer.status === options.expect : answer.status < 300;
    if (!expected) this.problems.push(`${method} ${path}: answered ${answer.status} instead of ${options.expect ?? '2xx'}: ${answer.text.slice(0, 300)}`);

    let anonymous: number | undefined;
    if (who === 'owner' && answer.route && !this.checkedLogin.has(answer.route)) {
      this.checkedLogin.add(answer.route);
      const { authorization, ...headers } = options.headers ?? {};
      anonymous = (await this.fetch(method, path, { ...options, headers })).status;
      if (anonymous !== 401) this.problems.push(`${method} ${path}: answered ${anonymous} without a login`);
    }
    this.exchanges.push({
      request: `${method} ${this.normalise(path)}${options.note ? ` (${options.note})` : ''}`, route: answer.route,
      ...(options.body && typeof options.body !== 'string' ? { sent: mask(JSON.parse(this.normalise(JSON.stringify(options.body))), ['uri', 'code', 'serviceAccount'], () => '<string>') } : {}),
      status: answer.status,
      ...(answer.type === 'application/json' ? {} : { type: answer.type }),
      body: answer.recorded(),
      ...(outsider && { outsider }), ...(anonymous && { anonymous }),
    });
    return answer.body;
  }

  get(path: string, options?: Options) { return this.send('GET', path, options); }
  post(path: string, body?: unknown, options?: Options) { return this.send('POST', path, { ...options, body }); }
  put(path: string, body?: unknown, options?: Options) { return this.send('PUT', path, { ...options, body }); }
  patch(path: string, body?: unknown, options?: Options) { return this.send('PATCH', path, { ...options, body }); }
  delete(path: string, options?: Options) { return this.send('DELETE', path, options); }

  /** Telemetry sent with an API key, saved before this returns. */
  async ingest(path: string, headers: Record<string, string>, body: unknown, options?: Options) {
    const before = await this.jobsAdded();
    const answer = await this.post(path, body, { as: 'none', headers, ...options });
    // Several routes answer before they add the job
    if (this.exchanges[this.exchanges.length - 1].status >= 300) return answer;
    await until(`a job from ${path}`, async () => (await this.jobsAdded()) > before);
    await until('the queues to empty', async () => {
      const keys = await this.redis.keys('{bull}:ingest.*');
      const failed = keys.filter((key) => key.endsWith(':failed'));
      if (failed.length) this.fail(`A queue job failed: ${failed.join(', ')}`);
      return !keys.some((key) => /:(wait|active|delayed|prioritized)$/.test(key));
    });
    return answer;
  }

  private async jobsAdded() {
    const counters = await this.redis.keys('{bull}:ingest.*:id');
    return counters.length ? (await this.redis.mget(counters)).reduce((sum, count) => sum + Number(count), 0) : 0;
  }

  private fail(message: string) {
    if (!this.problems.includes(message)) this.problems.push(message);
  }

  /** Signs a user in with the code from the email. */
  async signIn(uid: string, email = `${uid}@example.com`) {
    const token = loginToken(uid, email);
    await this.fetch('POST', '/api/auth/otp/send', {}, token);
    const answer = await this.fetch('POST', '/api/auth/otp/verify', { body: { code: this.emailedCode(email) } }, token);
    if (answer.status !== 200) throw new Error(`${uid} could not sign in: ${answer.text}`);
    await this.fetch('POST', '/api/user/sync', {}, token);
    // The free plan is created by the first read, which the dashboard does on load
    await this.fetch('GET', '/api/billing/subscription', {}, token);
  }

  emailedCode(email: string) {
    const mail = this.stack.outgoing.filter(({ url, body }) => url === '/emails' && [body.to].flat().includes(email)).pop();
    return mail?.body.html.match(/>(\d{6})</)?.[1];
  }

  /** Puts a workspace on the Business plan, the way a payment does. */
  async subscribe(ownerId: string) {
    await this.payment('subscription.active', subscription(ownerId, BUSINESS));
    this.exchanges.pop();
  }

  /** An event from the payment provider. */
  async payment(type: string, data: Record<string, unknown>, options?: Options) {
    const body = JSON.stringify({ type, data });
    const id = `event-${this.suite}-${type}-${this.exchanges.length}`;
    const timestamp = String(NOW / 1000);
    const signature = createHmac('sha256', Buffer.from('Y29udHJhY3Q=', 'base64')).update(`${id}.${timestamp}.${body}`).digest('base64');
    return this.post('/api/billing/dodo-webhook', body, {
      as: 'none', headers: { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp, 'webhook-signature': `v1,${signature}` }, ...options,
    });
  }
}

/** MCP tools answer with JSON inside a string. */
const unfold = (value: any) => {
  for (const part of value?.result?.content ?? []) {
    try { part.text = JSON.parse(part.text); } catch { /* plain text */ }
  }
  return value;
};

/** Keeps the type of a value that varies, and the length of a text: a whole key where its start belongs is noticed. */
const kindOf = (value: unknown) => {
  if (value === null) return null;
  if (typeof value === 'string') return `<string of ${value.length}>`;
  return `<${Array.isArray(value) ? 'array' : typeof value}>`;
};

const mask = (value: any, fields: string[], replace: (item: unknown) => unknown = kindOf): any => {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => mask(item, fields, replace));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fields.includes(key) ? replace(item) : mask(item, fields, replace)]));
};
