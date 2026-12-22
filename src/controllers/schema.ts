import { Request, Response, NextFunction } from 'express';
import mongoose from 'mongoose';

import { getTargetModel } from './view/engine';
import { canReadTarget } from '../middlewares/orgPermissions';

const TARGETS = ['apm', 'logs', 'vps', 'database', 'queue', 'uptime', 'rum', 'task', 'errors', 'runtime', 'web', 'firebase', 'ai'];

// Targets with a compound index on tenant key + time. Sorting any other target
// by time would run in memory over everything the owner has.
const TIME_SORTED = new Set(['apm', 'rum', 'logs', 'vps', 'database', 'runtime', 'firebase', 'ai']);

// ============================================================================
// SECURITY & INFERENCE BLACKLISTS
// Prevent sensitive or internal database fields from appearing in the UI schema
// ============================================================================
const SERVICE_BLACKLIST = ['_id', 'apiKey', 'ownerId', 'createdAt', 'updatedAt', '__v', 'encryptedServiceAccount', 'encryptedConfig', 'encryptedUri', 'connectionMeta', 'headers', 'body', 'leasedBy', 'leaseExpiresAt'];
const EVENT_BLACKLIST = ['ownerId', '__v'];

// ============================================================================
// TTL CACHE SYSTEM
// Prevents database DDoS if multiple users open the editor concurrently.
// Schemas rarely change minute-to-minute, so a 15-minute TTL is highly optimal.
// One entry per owner: field names are customer data.
// ============================================================================
type Field = { field: string; type: string; desc: string };
type OwnerSchema = Record<string, Field[]>;

interface CacheEntry { data: Promise<OwnerSchema>; expiresAt: number; bytes: number }
const schemaCache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
// A scan with a failed query is incomplete: retry soon, but not on every request.
const PARTIAL_TTL_MS = 60 * 1000;
const CACHE_MAX = 500;
// Customers choose how many attribute names they send, so entries are also limited by
// size. An owner over the limit still gets the full answer; it is just not kept.
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const ENTRY_MAX_BYTES = CACHE_MAX_BYTES / 8;
const FIELD_OVERHEAD_BYTES = 200;
const QUERY_TIMEOUT_MS = 3000;

// ============================================================================
// INFERENCE ENGINE
// ============================================================================

/**
 * Native driver sampling. Bypasses Mongoose overhead. The filter always limits
 * the sample to one owner. A failed query yields null.
 */
async function sampleCollection(model: any, filter: Record<string, any>, limit: number, sort?: Record<string, -1>): Promise<any[] | null> {
  try {
    let cursor = model.collection.find(filter);
    if (sort) cursor = cursor.sort(sort);
    return await cursor.limit(limit).maxTimeMS(QUERY_TIMEOUT_MS).toArray();
  } catch (error) {
    console.warn(`[Schema Engine] Failed to sample collection ${model.collection.name}:`, error);
    return null;
  }
}

const toField = (field: string, type: string): Field => ({ field, type, desc: `Auto-detected ${type}` });
const typeName = (instance: string) => (/^objectid$/i.test(instance) ? 'objectId' : instance.toLowerCase());

/** The fields a model declares, so that an owner without data still sees them. */
function declaredFields(model: { schema: any }, prefix = '', blacklist: string[] = []): Field[] {
  const result: Field[] = [];
  for (const [path, schemaType] of Object.entries<any>(model.schema.paths)) {
    if (path === '__v' || path.includes('$*') || blacklist.includes(path.split('.')[0])) continue;
    if (schemaType.options?.select === false) continue;

    const field = `${prefix}${path}`;
    if (schemaType.schema) {
      result.push(...declaredFields(schemaType, `${field}.`));
      continue;
    }

    const isArray = schemaType.instance === 'Array';
    const instance: string | undefined = isArray ? schemaType.caster?.instance : schemaType.instance;
    if (!instance || instance === 'Mixed' || instance === 'Map') continue;

    // As in the sampled documents: an array of ids is queried like a single id.
    const type = typeName(instance);
    result.push(toField(field, isArray && type !== 'objectId' ? `array<${type}>` : type));
  }
  return result;
}

/** A sampled field wins over a declared one with the same name. */
const mergeFields = (declared: Field[], sampled: Field[]): Field[] =>
  [...new Map([...declared, ...sampled].map((entry) => [entry.field, entry])).values()]
    .sort((a, b) => a.field.localeCompare(b.field));

/**
 * Deep recursive traversal to map JSON documents to MQL dot-notation paths.
 */
function inferSchemaFromDocs(docs: any[], prefix = '', blacklist: string[] = []): Field[] {
  const schemaMap = new Map<string, string>();

  function traverse(obj: any, currentPath: string) {
    if (obj === null || obj === undefined) return;

    if (Array.isArray(obj)) {
      if (obj.length > 0) {
        const first = obj[0];
        if (first && typeof first === 'object' && !(first instanceof Date)) {
          // If it's an array of objects, MQL queries it via dot notation: arrayField.childField
          traverse(first, currentPath);
        } else {
          schemaMap.set(currentPath, `array<${typeof first}>`);
        }
      } else {
        if (!schemaMap.has(currentPath)) schemaMap.set(currentPath, 'array');
      }
      return;
    }

    if (typeof obj === 'object') {
      // Handle native BSON types
      if (obj instanceof Date) {
        schemaMap.set(currentPath, 'date');
      } else if (obj._bsontype === 'ObjectID' || obj instanceof mongoose.Types.ObjectId) {
        schemaMap.set(currentPath, 'objectId');
      } else {
        // Standard Object
        for (const [key, value] of Object.entries(obj)) {
          // Ignore internal MongoDB fields universally
          if (key === '__v') continue;

          // Apply the security blacklist to root-level fields
          if (currentPath === '' && blacklist.includes(key)) continue;

          const newPath = currentPath ? `${currentPath}.${key}` : `${prefix}${key}`;
          traverse(value, newPath);
        }
      }
      return;
    }

    // Primitives (string, number, boolean)
    schemaMap.set(currentPath, typeof obj);
  }

  // Scan all sampled docs to build a comprehensive map of all possible fields.
  // FIX: Starting traversal with an empty string '' as the currentPath ensures 
  // our prefix logic applies correctly without doubling up the dots (e.g. service.._id).
  for (const doc of docs) {
    traverse(doc, '');
  }

  const result = [];
  for (const [field, type] of schemaMap.entries()) {
    if (!field) continue; // Safety net for empty roots

    result.push({
      field,
      type,
      desc: `Auto-detected ${type}`
    });
  }

  // Alphabetical sort for professional UI presentation
  return result.sort((a, b) => a.field.localeCompare(b.field));
}

// ============================================================================
// MAIN CONTROLLER
// ============================================================================
async function scanTarget(target: string, ownerId: string): Promise<{ fields: Field[]; complete: boolean }> {
  const { model, parentModel, foreignKey, timeField } = getTargetModel(target)!;

  const parentSample = parentModel
    ? await sampleCollection(parentModel, { ownerId }, 10, { _id: -1 })
    : [];
  const parents = parentSample ?? [];

  let eventSample: any[] | null = [];
  if (!parentModel || parents.length > 0) {
    const match = { [foreignKey]: parentModel ? { $in: parents.map((p) => p._id) } : ownerId };
    eventSample = await sampleCollection(model, match, 50, TIME_SORTED.has(target) ? { [timeField]: -1 } : undefined);
  }

  // Standard event fields (root level) with the event blacklist
  const eventSchema = mergeFields(
    declaredFields(model, '', EVENT_BLACKLIST),
    inferSchemaFromDocs(eventSample ?? [], '', EVENT_BLACKLIST),
  );

  // Joined service fields (prefixed with 'service.'), securely filtering sensitive properties
  const serviceSchema = parentModel
    ? mergeFields(
      declaredFields(parentModel, 'service.', SERVICE_BLACKLIST),
      inferSchemaFromDocs(parents, 'service.', SERVICE_BLACKLIST),
    )
    : [];

  return { fields: [...eventSchema, ...serviceSchema], complete: !!parentSample && !!eventSample };
}

const scanOwner = async (ownerId: string): Promise<{ schema: OwnerSchema; complete: boolean }> => {
  const scans = await Promise.all(TARGETS.map((target) => scanTarget(target, ownerId)));
  return {
    schema: Object.fromEntries(TARGETS.map((target, i) => [target, scans[i].fields])),
    complete: scans.every((scan) => scan.complete),
  };
};

const sizeOf = (schema: OwnerSchema): number => {
  let bytes = 0;
  for (const fields of Object.values(schema)) {
    for (const { field } of fields) bytes += field.length * 2 + FIELD_OVERHEAD_BYTES;
  }
  return bytes;
};

/** Drops expired entries, then the oldest ones until the cache is within its limits. */
const trimCache = (now: number): void => {
  let bytes = 0;
  for (const [ownerId, entry] of schemaCache) {
    if (entry.expiresAt <= now) schemaCache.delete(ownerId);
    else bytes += entry.bytes;
  }
  for (const [ownerId, entry] of schemaCache) {
    if (schemaCache.size <= CACHE_MAX && bytes <= CACHE_MAX_BYTES) break;
    schemaCache.delete(ownerId);
    bytes -= entry.bytes;
  }
};

/** The owner's schema, cached. Parallel requests share one scan. */
const getOwnerSchema = (ownerId: string): Promise<OwnerSchema> => {
  const now = Date.now();
  const cached = schemaCache.get(ownerId);
  if (cached && cached.expiresAt > now) return cached.data;

  const scan = scanOwner(ownerId);
  const entry: CacheEntry = { data: scan.then(({ schema }) => schema), expiresAt: now + CACHE_TTL_MS, bytes: 0 };
  const forget = () => { if (schemaCache.get(ownerId) === entry) schemaCache.delete(ownerId); };

  schemaCache.delete(ownerId); // re-inserting moves the owner to the newest position
  schemaCache.set(ownerId, entry);
  trimCache(now);

  scan.then(({ schema, complete }) => {
    entry.bytes = sizeOf(schema);
    if (entry.bytes > ENTRY_MAX_BYTES) return forget();
    if (!complete) entry.expiresAt = now + PARTIAL_TTL_MS;
    trimCache(Date.now());
  }).catch(forget);
  return entry.data;
};

/** For tests. */
export const cachedSchemaBytes = (): number => [...schemaCache.values()].reduce((sum, entry) => sum + entry.bytes, 0);

export const getDynamicSchema = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const schema = await getOwnerSchema((req as any).ownerId);

    // Filtered per request: members of one organization can have different roles.
    res.json({ schema: Object.fromEntries(Object.entries(schema).filter(([target]) => canReadTarget(req, target))) });
  } catch (error) {
    next(error);
  }
};
