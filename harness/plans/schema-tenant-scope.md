# schema-tenant-scope

**Goal.** `GET /api/schema`, the MCP tool `schema_get_dynamic` and the resource `senzor://schema`
describe only the caller's own data. Out of scope: the inference code, the response format, SQL.

## Current behaviour

`src/controllers/schema.ts` samples the newest 50 documents of each collection across **all** tenants
and caches one result for everybody for 15 minutes. Custom attribute names (`attributes.*`) of one
customer are therefore shown to others, including demo visitors.

## Change

`src/controllers/view/engine.ts`: export `getTargetModel`. No other change.

`src/controllers/schema.ts`:

1. Replace `COLLECTION_MAP` with a `TARGETS` list (the same 13 names, same order) and `getTargetModel`.
   Remove the imports this makes unused.
2. Sample per owner:
   - parents: `parentModel.collection.find({ ownerId }).sort({ _id: -1 }).limit(10)`; `[]` without a parent model
   - events: `model.collection.find(match).limit(50)`, where `match` is `{ [foreignKey]: { $in: parentIds } }`,
     or `{ ownerId }` for targets without a parent. Skip the query when there are no parents.
   - Sort events by `{ [timeField]: -1 }` only for targets with a compound index on key + time:
     `apm rum logs vps database runtime firebase ai`. For `task queue uptime errors web` do not sort: the
     sort would run in memory over everything the owner has.
   - `maxTimeMS: 3000` on both. Keep the existing "warn and return `[]`" on error. Drop `listCollections`:
     a missing collection already returns no documents.
3. An owner without data must still see the standard fields; today they see them because of other
   tenants. Add `declaredFields(model, prefix, blacklist)`, which reads `model.schema`:
   - recurse into nested schemas and document arrays with dot paths, as `inferSchemaFromDocs` does
   - use the existing type names: `string number boolean date objectId array array<string>` and so on
   - skip `__v`, blacklisted root fields, `select: false` fields, `Mixed`, `Map` and `$*` paths
   - merge: a sampled field wins over a declared one with the same name. Keep the sort by field name.
4. Cache per owner: `Map<ownerId, { data: Promise<...>, expiresAt }>`, at most 500 owners, evicting the
   oldest entry. Store the promise so that parallel requests share one scan, and delete it if it rejects.
5. When answering, leave out targets for which `canReadTarget(req, target)` is false. Cache the full
   result and filter per request, because members of one organization can have different roles.

## Compatibility

Response stays `{ schema: { [target]: { field, type, desc }[] } }`. The dashboard already falls back to `[]`
for a missing target. Fields that exist only in other tenants' data disappear; that is the point.

## Acceptance checks

New `src/tests/security/schema.test.ts`, without a database (stub `collection.find` per model with a small
chain, and make the stub honour the filter it is given):

- Alice's and Mallory's log events have different `attributes.*`; each sees only their own. **Fails today.**
- The same holds for a target with a parent service, and Mallory's service ids never reach Alice's event query.
- Mallory calling right after Alice does not get Alice's cached result.
- An owner without data gets standard fields for all 13 targets and no `apiKey`, `encrypted*`, `headers` or `ownerId`.
- A member with `logs: []` gets no `logs` key; the owner of the same organization does.
- Two parallel requests scan once. A failed scan is not cached as a rejection.
- `npm run verify` exits 0.

**Rollback.** Revert the commit. Nothing is stored.
