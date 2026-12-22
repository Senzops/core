// ============================================================================
// What the API docs say about each route, keyed by "METHOD /path".
// Statuses, limits and response bodies of the public routes are copied from the
// handlers, so change both together, then run `npm run openapi`.
// Dashboard routes need no entry: generate.ts reads them from the code.
// ============================================================================
import { z, type ZodTypeAny } from 'zod';
import {
  AiBatchSchema, ApmBatchSchema, QueueIngestSchema, RumBatchSchema, TaskBatchSchema, TelemetrySchema, WebIngestSchema,
} from '../utils/validation';
import { RELATIVE_RANGES } from '../utils/timeRange';
import { WEB_FILTER_FIELDS } from '../utils/webFilters';

export interface Reply {
  description: string;
  /** JSON body. */
  body?: ZodTypeAny;
  /** Text body, by content type. */
  text?: Record<string, string>;
}

export interface RouteDoc {
  tag: string;
  summary: string;
  description?: string;
  /** Any one of these is enough. Schemes inside one entry are needed together. */
  security: string[][];
  query?: Record<string, { description: string; schema: ZodTypeAny; required?: boolean }>;
  body?: ZodTypeAny;
  bodyTypes?: string[];
  replies: Record<number, Reply>;
}

export const SECURITY_SCHEMES = {
  serviceKey: { type: 'apiKey', in: 'header', name: 'x-service-api-key', description: 'Key of the monitored service, shown when you create it.' },
  logKey: { type: 'apiKey', in: 'header', name: 'x-log-api-key', description: 'Log ingestion key.' },
  serverId: { type: 'apiKey', in: 'header', name: 'x-vps-id', description: 'Server ID.' },
  apiKey: { type: 'apiKey', in: 'header', name: 'x-api-key', description: 'Server key for server metrics, or a web analytics API key.' },
  bearer: { type: 'http', scheme: 'bearer', description: 'Web analytics API key, or a service key for OpenTelemetry.' },
};

// --- Replies shared by several routes ---

const errorBody = z.object({ error: z.string() });
const failed = (description: string): Reply => ({ description, body: errorBody });
const broken = (description: string): Reply => ({ description, body: errorBody.extend({ message: z.string().optional() }) });

const LIMITED: Reply = {
  description: 'Too many requests from this IP address.',
  text: { 'text/html': 'Too many requests, please try again later.' },
};
const UNREADABLE = 'Server error. Also returned when the body is not valid JSON or is over the size limit.';
const NO_PLAN: Reply = {
  description: 'No active subscription, or the monthly ingestion limit is reached (`code` is then `QUOTA_EXCEEDED`).',
  body: errorBody.extend({ details: z.string().optional(), code: z.string().optional() }),
};
const INVALID_BATCH: Reply = {
  description: 'The body does not match the schema. `details` lists what is wrong.',
  body: errorBody.extend({ details: z.object({ name: z.string(), issues: z.array(z.object({}).passthrough()) }) }),
};

const count = z.number().int();
const accepted = (counts: z.ZodRawShape): Reply => ({
  description: 'Accepted. Processing continues in the background.',
  body: z.object({ status: z.literal('accepted'), ...counts }),
});

// --- Ingestion ---

const batch = (limit: string, doc: Pick<RouteDoc, 'summary' | 'description' | 'body'>, counts: z.ZodRawShape): RouteDoc => ({
  tag: 'Ingestion',
  security: [['serviceKey']],
  ...doc,
  description: [doc.description, `Up to ${limit} per request and 1,000 requests per minute per IP address.`].filter(Boolean).join('\n\n'),
  replies: {
    202: accepted(counts),
    400: INVALID_BATCH,
    401: failed('The key is missing or unknown.'),
    402: NO_PLAN,
    403: failed('The key belongs to another kind of service.'),
    429: LIMITED,
    500: broken(UNREADABLE),
  },
});

const rum = batch('1 MB', {
  summary: 'Send browser sessions',
  description: 'Page loads, web vitals and errors from a browser. Requests from a page outside the domains set for the service are refused.',
  body: RumBatchSchema,
}, { queuedTraces: count, queuedErrors: count, queuedLogs: count });

const LogEntry = z.object({
  message: z.string().optional().describe('Cut after 50,000 characters. Without it, the whole entry is stored as the message.'),
  level: z.string().optional(),
  severity: z.string().optional(),
  severityNumber: z.number().optional(),
  timestamp: z.string().optional().describe('Defaults to the time of arrival.'),
  source: z.string().optional().describe('Where the log comes from, for example `nginx`.'),
  service: z.string().optional().describe('Used as the source when `source` is not set.'),
  host: z.string().optional(),
  environment: z.string().optional(),
  traceId: z.string().optional(),
  spanId: z.string().optional(),
}).passthrough().describe('Any other field is stored as an attribute.');

// --- OpenTelemetry ---

const otlp = (what: string, field: string): RouteDoc => ({
  tag: 'OpenTelemetry',
  summary: `Send OpenTelemetry ${what}`,
  description: `Accepts OTLP over HTTP as JSON. Protobuf is not supported, so set the exporter protocol to \`http/json\`.\n\n`
    + 'The key decides which application, website or task service the data belongs to. '
    + 'Up to 10 MB per request and 2,000 requests per minute per IP address.\n\n'
    + 'Body format: [OTLP specification](https://opentelemetry.io/docs/specs/otlp/#otlphttp).',
  security: [['bearer']],
  body: z.object({ [field]: z.array(z.object({}).passthrough()) }),
  replies: {
    202: { description: 'Accepted. Processing continues in the background.', body: z.object({ message: z.string() }) },
    400: failed(`\`${field}\` is missing or not an array.`),
    401: failed('The Authorization header is missing or not a bearer token.'),
    402: NO_PLAN,
    403: failed('Unknown key.'),
    429: LIMITED,
    500: broken(UNREADABLE),
  },
});

// --- Web analytics ---

const WINDOW: RouteDoc['query'] = {
  range: { description: 'Time range ending now. Ignored when `start` and `end` are both set.', schema: z.enum(RELATIVE_RANGES).default('24h') },
  start: { description: 'Start of the range, ISO 8601. Use together with `end`.', schema: z.string().datetime() },
  end: { description: 'End of the range, ISO 8601.', schema: z.string().datetime() },
};
const FORMAT: RouteDoc['query'] = { format: { description: 'Response format.', schema: z.enum(['json', 'csv']).default('json') } };
const limitTo = (fallback: number) => ({ description: 'Most rows to return. Higher values are lowered to 500.', schema: z.number().int().min(1).max(500).default(fallback) });

const timeRange = z.object({
  effectiveStart: z.string().datetime(),
  effectiveEnd: z.string().datetime(),
  maxRetentionDays: z.number(),
  granularity: z.enum(['1m', '1h', '1d']),
});
const ranking = z.array(z.object({ name: z.string(), count: z.number() }));

export const DIMENSIONS = [
  'path', 'referrer', 'channel', 'country', 'region', 'city', 'browser', 'os', 'device',
  'language', 'screen', 'event', 'utm_source', 'utm_medium', 'utm_campaign',
] as const;

const analytics = (summary: string, query: RouteDoc['query'], body: z.ZodRawShape, csv?: string, badRequest?: Reply): RouteDoc => ({
  tag: 'Web analytics',
  summary,
  description: 'Reads the website the key was created for. The range is limited by the retention of your plan. '
    + 'Up to 120 requests per minute per IP address.',
  security: [['bearer'], ['apiKey']],
  query: { ...WINDOW, ...query, ...(csv && FORMAT) },
  replies: {
    200: { description: 'OK', body: z.object({ timeRange, ...body }), ...(csv && { text: { 'text/csv': csv } }) },
    400: badRequest ?? failed('Invalid range or dates.'),
    401: failed('No key was sent.'),
    403: failed('Invalid or revoked key.'),
    429: LIMITED,
    500: broken('Server error.'),
  },
});

export const PUBLIC_ROUTES: Record<string, RouteDoc> = {
  'POST /api/ingest/stats': {
    tag: 'Ingestion',
    summary: 'Send server metrics',
    description: 'Used by the server agent. Up to 1 MB per request and 60 requests per minute per IP address.',
    security: [['serverId', 'apiKey']],
    body: z.object({ metrics: TelemetrySchema }),
    replies: {
      200: { description: 'Accepted. Processing continues in the background.', body: z.object({ status: z.literal('ok') }) },
      400: failed('`x-vps-id` or `x-api-key` is missing.'),
      401: failed('Unknown server or wrong key.'),
      402: NO_PLAN,
      429: LIMITED,
      500: broken('Server error. Also returned when the metrics do not match the schema, the body is not valid JSON or it is over the size limit.'),
    },
  },
  'POST /api/ingest/web': {
    tag: 'Ingestion',
    summary: 'Send a web analytics event',
    description: 'A page view, a ping that extends the visit, or a custom event. `eventName` is required for custom events, '
      + 'which can carry up to 50 properties. Needs no key: `webId` names the website.\n\n'
      + 'Up to 1 MB per request and 200 requests per minute per IP address.',
    security: [],
    body: WebIngestSchema,
    replies: {
      200: { description: 'Accepted. Bots get the same answer but are not counted.', text: { 'text/html': 'ok' } },
      400: {
        description: 'The body does not match the schema. `details` lists the problems by field.',
        body: errorBody.extend({ details: z.record(z.array(z.string())).optional() }),
      },
      401: failed('`webId` is missing or unknown.'),
      402: NO_PLAN,
      429: LIMITED,
      500: broken(UNREADABLE),
    },
  },
  'POST /api/ingest/apm': batch('5 MB', {
    summary: 'Send application traces',
    description: 'Traces, errors, logs and runtime metrics from a backend application. Older SDKs send a plain array of traces, which still works.',
    body: ApmBatchSchema,
  }, { queuedTraces: count, queuedErrors: count, queuedLogs: count, queuedRuntimeMetrics: count }),
  'POST /api/ingest/task': batch('5 MB', {
    summary: 'Send task runs',
    description: 'Runs, errors and logs of background jobs and cron tasks.',
    body: TaskBatchSchema,
  }, { queuedRuns: count, queuedLogs: count }),
  'POST /api/ingest/ai': batch('5 MB', {
    summary: 'Send AI traces',
    description: 'LLM calls, tool calls, scores, errors and logs. Costs are calculated by Senzor, not taken from the request.',
    body: AiBatchSchema,
  }, { queuedTraces: count, queuedGenerations: count, queuedScores: count, queuedErrors: count, queuedLogs: count }),
  // The route asks for 5 MB, but the global 1 MB parser runs first.
  'POST /api/ingest/queue': batch('1 MB', {
    summary: 'Send queue metrics',
    description: 'Used by the queue collector. Up to 1,000 samples per request.',
    body: QueueIngestSchema,
  }, { queued: count }),
  'POST /api/ingest/rum': {
    ...rum,
    replies: {
      ...rum.replies,
      400: {
        description: 'The body does not match the schema (`details` lists what is wrong), or the Origin header is not a valid address.',
        body: (INVALID_BATCH.body as z.AnyZodObject).partial({ details: true }),
      },
      403: failed('The key belongs to another kind of service, or the page is not on an allowed domain.'),
    },
  },
  'POST /api/ingest/rum/sourcemap': {
    tag: 'Ingestion',
    summary: 'Upload a source map',
    description: 'Makes browser stack traces readable. A new upload for the same release and file replaces the old one. '
      + 'The latest 500 files of a service are kept.\n\nUp to 20 MB per request and 1,000 requests per minute per IP address.',
    security: [['serviceKey']],
    body: z.object({
      fileName: z.string().describe('Name of the minified file. Folders are ignored.'),
      sourceMap: z.union([z.string(), z.object({}).passthrough()]).describe('The source map, as JSON or as a string.'),
      release: z.string().default('default').describe('Cut after 100 characters.'),
    }),
    replies: {
      201: { description: 'Stored.', body: z.object({ message: z.string(), fileName: z.string(), release: z.string(), size: count }) },
      400: failed('`fileName` or `sourceMap` is missing.'),
      401: failed('The key is missing.'),
      403: failed('Unknown key.'),
      413: failed('The source map is over 8 MB after compression.'),
      429: LIMITED,
      500: broken(UNREADABLE),
    },
  },
  'POST /api/ingest/logs': {
    tag: 'Ingestion',
    summary: 'Send logs',
    description: 'One log entry, an array of entries, or one entry per line (NDJSON). The first 2,000 entries of a request are stored. '
      + 'NDJSON is read up to 5,000 lines, and lines that are not valid JSON are skipped without being counted.\n\n'
      + 'Up to 1 MB of JSON or 4 MB of NDJSON per request, and 1,000 requests per minute per IP address.',
    security: [['logKey']],
    body: z.union([LogEntry, z.array(LogEntry)]),
    bodyTypes: ['application/json', 'application/x-ndjson'],
    replies: {
      202: accepted({ queuedLogs: count, dropped: count.describe('Entries that were read but are over the limit of 2,000.') }),
      400: failed('The list of entries is empty.'),
      401: failed('The key is missing or unknown.'),
      402: NO_PLAN,
      403: failed('The key is not a log ingestion key.'),
      429: LIMITED,
      500: broken(UNREADABLE),
    },
  },

  'POST /api/otlp/v1/traces': otlp('traces', 'resourceSpans'),
  'POST /api/otlp/v1/logs': otlp('logs', 'resourceLogs'),

  'GET /api/v1/web/overview': analytics('Get totals', {}, {
    overview: z.object({
      totalViews: z.number(),
      uniqueVisitors: z.number(),
      avgDuration: z.number().describe('Average visit, in seconds.'),
      bounceRate: z.number().describe('Percent of visits with a single page view.'),
    }),
  }),
  'GET /api/v1/web/timeseries': analytics('Get views and visitors over time', {}, {
    series: z.array(z.object({ time: z.string(), views: z.number(), visitors: z.number() }))
      .describe('Periods without page views are left out.'),
  }, 'time,views,visitors'),
  'GET /api/v1/web/breakdown': analytics('Get the top values of a dimension', {
    dimension: { description: 'What to group by.', schema: z.enum(DIMENSIONS), required: true },
    limit: limitTo(50),
  }, { dimension: z.enum(DIMENSIONS), results: ranking }, 'name,count', {
    description: 'Invalid range or dates, or an unknown dimension (`validDimensions` then lists the valid ones).',
    body: errorBody.extend({ validDimensions: z.array(z.string()).optional() }),
  }),
  'GET /api/v1/web/events': analytics('Get the top custom events', { limit: limitTo(100) }, { events: ranking }, 'name,count'),
};

/** In neither spec, with the reason. Any other route that is not public is listed in the dashboard spec. */
export const UNDOCUMENTED: Record<string, string> = {
  'GET /health': 'Used by the container health check',
  'GET /status': 'Demo that fails on purpose',
  'POST /api/billing/paddle-webhook': 'Called by the payment provider',
  'POST /api/billing/dodo-webhook': 'Called by the payment provider',
  'POST /api/mcp/': 'MCP protocol',
  'GET /api/mcp/': 'MCP protocol',
  'DELETE /api/mcp/': 'MCP protocol',
  'GET /api/mcp/sse': 'MCP protocol',
  'POST /api/mcp/sse': 'MCP protocol',
  'POST /api/mcp/messages': 'MCP protocol',
};
export const UNDOCUMENTED_PREFIXES: Record<string, string> = {
  '/docs/': 'The docs themselves',
  '/^\\/\\.well-known\\/': 'OAuth discovery for MCP clients, always a 404',
};

const RANGE = ['range', 'start', 'end'];
/** Query parameters read by a helper instead of the handler itself. */
export const QUERY_HELPERS: Record<string, string[]> = {
  resolveTimeRange: RANGE,
  rangeCacheKey: RANGE,
  hasDimensionFilter: ['model', 'provider', 'operation'],
  buildGenFilter: ['model', 'provider', 'operation'],
  parseWebFilters: Object.keys(WEB_FILTER_FIELDS).map((name) => `f_${name}`),
  buildScopedQuery: [...RANGE, 'search'],
};

export const DASHBOARD_TAGS: Record<string, string> = {
  ai: 'AI', alerts: 'Alerts', apm: 'APM', auth: 'Sign-in', billing: 'Billing', dashboard: 'Dashboard', data: 'Import and export',
  database: 'Databases', errors: 'Errors', firebase: 'Firebase', logs: 'Logs', mcp: 'MCP keys', 'monitor-board': 'Monitor boards',
  org: 'Organizations', public: 'Shared dashboards', queue: 'Queues', rum: 'RUM', schema: 'Query editor', shares: 'Shares',
  task: 'Tasks', uptime: 'Uptime', user: 'Account', views: 'Custom views', vps: 'Servers', web: 'Web analytics',
};
