// ============================================================================
// Describes bodies from the recordings of the contract tests, which are real
// answers of the server. They show which fields exist, not which are always
// there, so nothing is marked as required.
// ============================================================================
import fs from 'node:fs';
import path from 'node:path';
import type { Exchange } from '../tests/contract/client';

type Schema = Record<string, unknown>;

const RECORDINGS = path.join(__dirname, '../tests/contract/recordings');

export const loadExchanges = (): Exchange[] => fs.readdirSync(RECORDINGS).sort()
  .flatMap((file) => JSON.parse(fs.readFileSync(path.join(RECORDINGS, file), 'utf8')));

/** Objects whose keys are chosen by customers or depend on the data. */
const FREE_FORM = new Set([
  'attributes', 'config', 'connectionMeta', 'context', 'facets', 'headers', 'metadata', 'params', 'props', 'toolCalls',
]);

/** The schema that all of these values match. */
export const describeValues = (values: unknown[], name = ''): Schema => {
  if (name === 'query') return {}; // An object or a list of steps
  const kinds = new Map<string, unknown[]>();
  const maskedKinds = new Set<string>(); // Values that vary are recorded as their type
  for (const value of values) {
    const masked = typeof value === 'string' && value.match(/^<(string|number|boolean|array|object)(?: of \d+)?>$/)?.[1];
    if (masked) { maskedKinds.add(masked); continue; }
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
    if (value !== undefined) kinds.set(kind, [...(kinds.get(kind) ?? []), value]);
  }
  if (maskedKinds.size) return maskedKinds.size === 1 && !kinds.size ? { type: [...maskedKinds][0] } : {};
  const nullable = kinds.delete('null');
  if (kinds.size !== 1) return {}; // Only null was seen, or a mix
  const [[kind, seen]] = kinds;
  const type = nullable ? [kind, 'null'] : kind;

  if (kind === 'array') return { type, items: describeValues((seen as unknown[][]).flat(), name) };
  if (kind === 'object') {
    const objects = seen as Record<string, unknown>[];
    const keys = [...new Set(objects.flatMap(Object.keys))];
    if (FREE_FORM.has(name) || keys.some((key) => !/^\w+$/.test(key))) return { type };
    return { type, properties: Object.fromEntries(keys.map((key) => [key, describeValues(objects.map((object) => object[key]), key)])) };
  }
  if (kind === 'string' && seen.every((value) => /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value as string))) return { type, format: 'date-time' };
  return { type };
};

/** Every answer that was recorded for a route, by status. Server errors are not part of the API. */
export const describeResponses = (exchanges: Exchange[]) => {
  const byStatus = new Map<number, Exchange[]>();
  for (const exchange of exchanges) if (exchange.status < 500) byStatus.set(exchange.status, [...(byStatus.get(exchange.status) ?? []), exchange]);
  return Object.fromEntries([...byStatus].map(([status, answers]) => {
    const errors = [...new Set(answers.map(({ body }) => (body as { error?: unknown } | null)?.error).filter((error) => typeof error === 'string'))];
    const types = [...new Set(answers.map(({ type }) => type ?? 'application/json'))];
    return [status, {
      description: status < 300 ? 'Success.' : errors.join(' ') || 'Refused.',
      content: Object.fromEntries(types.map((type) => [type, {
        schema: type === 'application/json' ? describeValues(answers.filter((answer) => !answer.type).map(({ body }) => body)) : { type: 'string' },
      }])),
    }];
  }));
};

/** A body that the handler checks by hand: names from its code, types from the recorded requests. */
export const describeBody = (names: string[], exchanges: Exchange[]): Schema => {
  const sent = exchanges.filter(({ status }) => status < 300).map((exchange) => exchange.sent).filter(Boolean) as Record<string, unknown>[];
  return { type: 'object', properties: Object.fromEntries(names.map((name) => [name, describeValues(sent.map((body) => body[name]), name)])) };
};
