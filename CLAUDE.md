# Senzor backend

API, telemetry ingest and background workers. Express 4, Mongoose, BullMQ on Redis, Socket.IO, Zod.

## Commands

| | |
|---|---|
| `npm run verify` | Harness check, types, lint, tests and contract tests. Must pass before work is called done. Needs Docker. |
| `npm run contract` | Runs the real server and queue consumers on MongoDB and Redis in Docker and compares every route's answers with `src/tests/contract/recordings/`. `-- vps web` runs single suites. |
| `npm run load` | Ingest load test. Run the old and the new version one after the other when storage or ingest changes: `docs/load-baseline.md`. |
| `npm test` | Tests only. No database or network needed. |
| `npm run lint` | Finds bugs, not style. Old problems are counted in `eslint-suppressions.json`; do not add new ones there. |
| `npm run openapi` | Rewrites the API specs. Needed after changing a route or a request schema. |
| `npm run dev` | API and worker. Needs `src/config/.env` (see README). |

## Where things are

- `src/server/index.ts`: every route, in an order that matters (public routers mount before the authenticated one)
- `src/worker/index.ts`: cron jobs and queue consumers, a separate process
- `src/controllers/<domain>/`: `main` is CRUD, `ingest` is writes, `stats` is reads
- `src/openapi/`: the API docs. `describe.ts` holds the public routes, dashboard routes are read from the code. Tests compare both with the real routes. CI fails on a breaking change unless `harness/api-breaking-changes.md` approves it
- `src/tests/contract/suites/`: a request for every route. After a wanted change of an answer: `npm run contract -- --update <suite>`, and read the diff. An old field that disappears breaks clients
- `src/mcp/tools.ts`: MCP tools call the same controllers with a fake request, so a changed response changes MCP too
- `docs/architecture.md`: how data flows, and what lives only in memory

## Rules that are easy to break

- **Tenancy:** every query filters by `req.ownerId`, a user id or `org_<orgId>`. Child collections (traces, runs, metrics) have no `ownerId`: check the parent service first.
- **New dashboard route:** its first path segment needs an entry in `src/middlewares/orgPermissions.ts`, or writes are refused in organizations. A test enforces this.
- **Values from a body or query string** can be objects. Check `typeof x === 'string'` before using one in a database filter.
- **Jobs that load every tenant's rows** must compare `ownerId` before one row affects another.
- **User-written queries** go through `sanitizeMql` in `src/utils/mqlGuard.ts`, nowhere else.
- **URLs supplied by customers** are requested with `sendToCustomerUrl` in `src/utils/safeHttp.ts`, never `fetch`.
- **Connections to hosts that customers monitor** run inside `forCustomer` (`src/utils/customerConnections.ts`), axios also with `customerHttpOptions()`. Adapters in a registry already run inside it. Never open our own database or Redis client there: it would be refused.
- **Secrets:** `select: false` on the schema field. Encrypted values use `src/utils/crypto.ts`.
- **Single-run jobs** use `acquireSystemLock`. Its TTL must exceed the normal run time.
- **Untrusted socket payloads** may be `null`. A throw in a socket handler kills the API process.
- **Retention:** a new telemetry collection needs `applyPlanBasedTtl` and an entry in `src/services/retentionRegistry.ts`.
- Files use CRLF on Windows checkouts. Keep whatever the file has.

Workflow, agents and current work: `harness/README.md`.
