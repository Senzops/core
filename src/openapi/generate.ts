// ============================================================================
// Builds public.json and dashboard.json, the two specs behind /docs.
// Run `npm run openapi` after changing a route, a request schema or describe.ts,
// and commit the result.
// Never runs in production: the server only serves the committed files.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import type { ZodTypeAny } from 'zod';
import * as validation from '../utils/validation';
import {
  DASHBOARD_TAGS, PUBLIC_ROUTES, QUERY_HELPERS, SECURITY_SCHEMES, UNDOCUMENTED, UNDOCUMENTED_PREFIXES, type Reply, type RouteDoc,
} from './describe';
import { describeBody, describeResponses, loadExchanges } from './recorded';

/** Loads the real server without a database, network or the developer's .env. */
export const loadApp = async (): Promise<any> => {
  for (const name of Object.keys(process.env)) if (name.startsWith('FIREBASE')) delete process.env[name];
  Object.assign(process.env, {
    NODE_ENV: 'test', MONGO_URI: 'mongodb://127.0.0.1:1/none', REDIS_QUEUE_URL: 'redis://127.0.0.1:1', RESEND_API_KEY: 're_none',
  });
  const { logger } = await import('../utils/logger');
  logger.silent = true;
  console.error = () => {}; // BullMQ prints every failed connection to Redis
  const { default: mongoose } = await import('mongoose');
  mongoose.connect = () => new Promise(() => {}); // The server starts listening only once connected
  return (await import('../server')).app;
};

export interface Route {
  key: string; // "METHOD /path"
  url: string;
  handler: Function;
  needsLogin: boolean;
}

/** Every route of an Express 4 app, in the order Express tries them. */
export const listRoutes = (app: any): Route[] => {
  // A router that runs authenticateUser also guards every later route below the same
  // path, even outside that router: requests pass through it first.
  const guarded: string[] = [];
  const walk = (layers: any[], prefix: string): Route[] => layers.flatMap((layer) => {
    if (layer.route) {
      const handlers: Function[] = layer.route.stack.map((entry: any) => entry.handle);
      return [layer.route.path].flat().flatMap((p) => Object.keys(layer.route.methods).map((method) => ({
        key: `${method.toUpperCase()} ${prefix}${p}`,
        url: `${prefix}${p}`,
        handler: handlers[handlers.length - 1],
        needsLogin: handlers.some((handler) => handler.name === 'authenticateUser') || guarded.some((path) => `${prefix}${p}`.startsWith(`${path}/`)),
      })));
    }
    if (layer.handle?.name === 'authenticateUser') guarded.push(prefix);
    if (!layer.handle?.stack) return [];
    const mount = layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
    return walk(layer.handle.stack, prefix + mount);
  });
  return walk(app._router.stack, '');
};

// Loaded without its types: they make tsc run out of memory
const { zodToJsonSchema: convert }: {
  zodToJsonSchema: (schema: ZodTypeAny, options: object) => Record<string, unknown>;
} = require('zod-to-json-schema');

const toJsonSchema = (schema: ZodTypeAny) => {
  const { $schema, ...json } = convert(schema, {
    target: 'jsonSchema2019-09',
    $refStrategy: 'none',
    removeAdditionalStrategy: 'strict', // Unknown fields are ignored, not refused
    effectStrategy: 'input',            // Describe what clients send, not what it becomes
    pipeStrategy: 'input',
  });
  return JSON.parse(JSON.stringify(json), (key, value) => {
    // The default, but writing it down puts a made-up field in Swagger UI's examples
    if (key === 'additionalProperties' && value === true) return undefined;
    // `.optional().nullable()` adds an alternative that matches nothing
    if (Array.isArray(value?.anyOf)) {
      const anyOf = value.anyOf.filter((option: unknown) => JSON.stringify(option) !== '{"not":{}}');
      if (anyOf.length === 1) { const { anyOf: _, ...rest } = value; return { ...anyOf[0], ...rest }; }
      return { ...value, anyOf };
    }
    return value;
  });
};

const toResponse = ({ description, body, text }: Reply) => ({
  description,
  ...((body || text) && {
    content: {
      ...(body && { 'application/json': { schema: toJsonSchema(body) } }),
      ...Object.fromEntries(Object.entries(text ?? {}).map(([type, example]) => [type, { schema: { type: 'string' }, example }])),
    },
  }),
});

const toOperation = (doc: RouteDoc) => ({
  tags: [doc.tag],
  summary: doc.summary,
  description: doc.description,
  security: doc.security.map((schemes) => Object.fromEntries(schemes.map((name) => [name, []]))),
  parameters: doc.query && Object.entries(doc.query).map(([name, { description, schema, required = false }]) => (
    { name, in: 'query', required, description, schema: toJsonSchema(schema) }
  )),
  requestBody: doc.body && {
    required: true,
    content: Object.fromEntries((doc.bodyTypes ?? ['application/json']).map((type) => [type, { schema: toJsonSchema(doc.body!) }])),
  },
  responses: Object.fromEntries(Object.entries(doc.replies).map(([status, reply]) => [status, toResponse(reply)])),
});

export const buildPublicSpec = () => {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const [route, doc] of Object.entries(PUBLIC_ROUTES)) {
    const [method, url] = route.split(' ');
    (paths[url] ??= {})[method.toLowerCase()] = toOperation(doc);
  }
  return JSON.parse(JSON.stringify({ // Drops undefined fields
    openapi: '3.1.0',
    info: {
      title: 'Senzor API',
      version: '1.0.0',
      description: 'Send telemetry to Senzor and read your web analytics.',
    },
    servers: [{ url: '/' }],
    tags: [
      { name: 'Ingestion', description: 'Used by the Senzor SDKs and agents.' },
      { name: 'OpenTelemetry', description: 'For applications that already use OpenTelemetry.' },
      { name: 'Web analytics', description: 'Read the statistics of a website.' },
    ],
    paths,
    components: { securitySchemes: SECURITY_SCHEMES },
  }));
};

// --- Dashboard ---

/** The schema a handler checks its body or query with, found in the handler's own code so that it cannot go stale. */
const findSchema = (handler: Function, source: 'body' | 'query'): ZodTypeAny | undefined => {
  const input = source === 'body' ? '(?:req\\.body|rawBody)' : 'req\\.query';
  const name = handler.toString().match(new RegExp(`(\\w+Schema)\\.(?:safeParse|parse)\\(${input}\\)`))?.[1];
  if (!name) return undefined;
  const controller = Object.values(require.cache).find((m) => m?.filename.includes('controllers') && m.exports[handler.name] === handler);
  const schema = controller?.exports[name] ?? (validation as Record<string, unknown>)[name];
  if (!schema) throw new Error(`${handler.name} uses ${name}: export it so that it can be documented`);
  return schema as ZodTypeAny;
};

/** The body fields a handler reads without a schema, found in its code. */
const findBodyNames = (handler: Function): string[] => {
  const code = handler.toString();
  const names = [...code.matchAll(/req\.body\??\.(\w+)/g)].map((match) => match[1]);
  for (const [, fields] of code.matchAll(/\{([^{}]*)\}\s*=\s*req\.body\b/g)) {
    names.push(...fields.split(',').map((field) => field.trim().match(/^\w+/)?.[0] ?? '').filter(Boolean));
  }
  return [...new Set(names)];
};

/** The query parameters a handler reads without a schema, found in its code. */
const findQueryNames = (handler: Function): string[] => {
  const code = handler.toString();
  const names = [...code.matchAll(/req\.query\??\.(\w+)/g)].map((match) => match[1]);
  for (const [, fields] of code.matchAll(/\{([^{}]*)\}\s*=\s*req\.query\b/g)) {
    names.push(...fields.split(',').map((field) => field.trim().match(/^\w+/)?.[0] ?? '').filter(Boolean));
  }
  for (const [helper, params] of Object.entries(QUERY_HELPERS)) {
    if (new RegExp(`\\b${helper}\\)?\\(req\\b`).test(code)) names.push(...params);
  }
  const unknown = [...code.matchAll(/(\w+)\)?\(req\.query\b(?!\.)/g)].map((match) => match[1])
    .find((helper) => !(helper in QUERY_HELPERS) && !/^(safeParse|parse)$/.test(helper));
  if (unknown) throw new Error(`${handler.name} passes the query to ${unknown}: add it to QUERY_HELPERS`);
  return [...new Set(names)];
};

const ACRONYMS = new Set(['ai', 'api', 'apm', 'mcp', 'otp', 'rum', 'vps']);
/** getVpsStats -> "Get VPS stats" */
const toSummary = (name: string) => {
  const words = name.replace(/([a-z])([A-Z])/g, '$1 $2').split(' ').map((word) => word.toLowerCase());
  const text = words.map((word) => (ACRONYMS.has(word) ? word.toUpperCase() : word)).join(' ');
  return text[0].toUpperCase() + text.slice(1);
};

export const HAND_CHECKED_BODY = 'The body has no schema: the fields are read from the code, and which of them are required is not listed.';

export const listDashboardRoutes = (app: any) => listRoutes(app).filter(({ key, url }) => (
  !(key in PUBLIC_ROUTES) && !(key in UNDOCUMENTED)
  && !Object.keys(UNDOCUMENTED_PREFIXES).some((prefix) => url.startsWith(prefix))
));

export const buildDashboardSpec = (app: any) => {
  const paths: Record<string, Record<string, unknown>> = {};
  const exchanges = loadExchanges();
  for (const { key, url, handler, needsLogin } of listDashboardRoutes(app)) {
    const method = key.split(' ')[0].toLowerCase();
    const recorded = exchanges.filter(({ route }) => route === key);
    const body = findSchema(handler, 'body');
    const bodyNames = body ? [] : findBodyNames(handler);
    const querySchema = findSchema(handler, 'query');
    const query = querySchema && toJsonSchema(querySchema);
    const segment = url.split('/')[2];
    (paths[url.replace(/:(\w+)/g, '{$1}')] ??= {})[method] = {
      tags: [DASHBOARD_TAGS[segment] ?? segment],
      summary: toSummary(handler.name),
      description: bodyNames.length ? HAND_CHECKED_BODY : undefined,
      security: needsLogin ? [{ login: [] }] : [],
      parameters: [
        ...[...url.matchAll(/:(\w+)/g)].map(([, name]) => ({ name, in: 'path', required: true, schema: { type: 'string' } })),
        ...Object.entries(query?.properties ?? {}).map(([name, schema]) => (
          { name, in: 'query', required: (query.required ?? []).includes(name), schema }
        )),
        ...findQueryNames(handler).filter((name) => !(name in (query?.properties ?? {})))
          .map((name) => ({ name, in: 'query', required: false, schema: { type: 'string' } })),
      ],
      requestBody: body ? { required: !body.safeParse({}).success, content: { 'application/json': { schema: toJsonSchema(body) } } }
        : bodyNames.length ? { content: { 'application/json': { schema: describeBody(bodyNames, recorded) } } } : undefined,
      responses: { ...describeResponses(recorded), ...(needsLogin && { 401: { description: 'Not signed in.' } }) },
    };
  }
  return JSON.parse(JSON.stringify({
    openapi: '3.1.0',
    info: {
      title: 'Senzor dashboard API',
      version: '1.0.0',
      description: 'The API behind the Senzor dashboard. It can change without notice: build on the public API instead.\n\n'
        + 'Requests act on your personal workspace, or on an organization when the `x-org-id` header is set.',
    },
    servers: [{ url: '/' }],
    tags: Object.values(DASHBOARD_TAGS).sort().map((name) => ({ name })),
    paths,
    components: {
      securitySchemes: { login: { type: 'http', scheme: 'bearer', description: 'The sign-in token of the dashboard. It expires after an hour.' } },
    },
  }));
};

if (require.main === module) {
  const write = (file: string, spec: unknown) => fs.writeFileSync(path.join(__dirname, file), JSON.stringify(spec, null, 2) + '\n');
  write('public.json', buildPublicSpec());
  if (!fs.existsSync(path.join(__dirname, 'dashboard.json'))) write('dashboard.json', {}); // The server imports it
  loadApp().then((app) => {
    write('dashboard.json', buildDashboardSpec(app));
    process.exit(0); // The server keeps timers and connections open
  }).catch((error) => {
    process.stderr.write(`${error.stack}\n`);
    process.exit(1);
  });
}
