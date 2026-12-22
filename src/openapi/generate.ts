// ============================================================================
// Builds public.json, the spec behind /docs. Run `npm run openapi` after changing
// a public route, its schema or describe.ts, and commit the result.
// Never runs in production: the server only serves the committed file.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import type { ZodTypeAny } from 'zod';
import { PUBLIC_ROUTES, SECURITY_SCHEMES, type Reply, type RouteDoc } from './describe';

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

/** Every route of an Express 4 app, as "METHOD /path". */
export const listRoutes = (layers: any[], prefix = ''): string[] => layers.flatMap((layer) => {
  if (layer.route) {
    return [layer.route.path].flat().flatMap((p) => Object.keys(layer.route.methods).map((m) => `${m.toUpperCase()} ${prefix}${p}`));
  }
  if (!layer.handle?.stack) return [];
  const mount = layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace('\\/?(?=\\/|$)', '').replace(/\\\//g, '/');
  return listRoutes(layer.handle.stack, prefix + mount);
});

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

if (require.main === module) {
  fs.writeFileSync(path.join(__dirname, 'public.json'), JSON.stringify(buildPublicSpec(), null, 2) + '\n');
}
