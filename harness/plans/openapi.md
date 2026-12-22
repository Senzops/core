# openapi

**Changed by the owner on 2026-12-22: no Swagger in the frontend.** Both specs are served by the API at `/docs`, in one page with a
list to switch between them (`/docs/openapi.json` and `/docs/dashboard.json`). There is no dashboard page and no
`/api/docs/dashboard.json`. This replaces "URLs", "Login" and step 2 below wherever they differ.
Both specs are open to everyone (owner, 2026-12-22). The routes themselves still ask for a login.

**Goal.** Swagger UI in production: public for ingest and web analytics, behind login for the dashboard API.
The spec is generated from the Zod schemas, and the build fails when it no longer matches the routes.

**Out of scope.** Changing any route, header or validation result; adding validation where there is none;
fixing the bugs listed at the end; documenting Socket.IO or MCP tools; moving to Zod 4.

**Order.** Step 1 alone gives a useful public page. Each step is reviewed and shipped on its own.

## Current behaviour

- `src/server/index.ts` registers 267 routes and exports nothing. It loads `.env` only when `MONGO_URI` is unset (`:180`).
- `/docs` is free: outside `/api` there are only `/health`, `/status` and `/.well-known/*` (`:369`, `:868`). Unknown `/api/*` paths answer 401, because `dataImportRouter` and `apiRouter` authenticate everything (`:853`, `:865`).
- `authenticateUser` lets anyone in for GET with `x-demo-mode: true` (`src/middlewares/index.ts:12`), and `requireOtpVerified` lets demo users through.
- 47 request schemas are applied in controllers, about 14 of them private to their file. No response has a schema.

## Decisions

| | Choice | Why |
|---|---|---|
| Converter | `zod-to-json-schema` 3.25.2 (ISC), dev dependency | Already in the lockfile through the MCP SDK, reads Zod 3, converts all 39 exported schemas. No longer maintained, but Zod 3 is frozen too, and Zod 4 has this built in. `@asteasolutions/zod-to-openapi` supports Zod 3 only in 7.3.4, also unmaintained, and adds a dependency. `zod-openapi` 5 and 6 are aimed at Zod 4 schemas. |
| Format | OpenAPI 3.1 | Its schemas are plain JSON Schema, so no translation layer. Swagger UI 5 and oasdiff read it. |
| UI | `swagger-ui-dist` 5.36.0 (Apache-2.0), self-hosted | A CDN would need a looser CSP and fails on closed networks. Costs 13 MB in the image; only 2 of its files are served. Its install-time analytics are turned off with `scarfSettings` in `package.json`. |
| When built | On the developer's machine, committed as JSON | No start-up work, no converter in production, and every API change shows up in a diff. |

**URLs**

| URL | Access |
|---|---|
| `GET /docs` | Public page |
| `GET /docs/openapi.json` | Public spec, 15 operations |
| `GET /docs/init.js`, `swagger-ui.css`, `swagger-ui-bundle.js` | Public assets |
| `GET /api/docs/dashboard.json` | Signed-in and OTP-verified users only |
| `senzor.dev/dashboard/api-docs` | Page in the existing dashboard that shows it |

**Login.** The spec is protected, not the page.

| Option | Verdict |
|---|---|
| Page inside the dashboard, spec fetched with the user's token | **Chosen.** Login, OTP and token refresh already work there (`frontend/src/lib/auth.tsx`). |
| Public page on the API host that asks for a token | Users would paste a Firebase token that expires after an hour. |
| Basic auth or a secret in the environment | Shared, cannot be revoked per person, one more setting for self-hosters, and it uses the same `Authorization` header. |

The route has its own chain, outside `apiRouter`: `authenticateUser`, refuse `isDemo` with 403, `requireOtpVerified()`, send.

**Try it out.** Only the four `GET /api/v1/web/*` routes: read-only, limited to one website by the key, 120 requests
a minute. Ingest is off because it would write into real data and use up quota. Everything on the dashboard page is off.
One Swagger UI setting does this: `supportedSubmitMethods: ['get']`, and `[]` for the dashboard.

**Not in the public spec.** Everything except `/api/ingest/*`, `/api/otlp/*` and `/api/v1/web/*`. Also left out: key prefixes,
the `apiKey` query and body fallbacks, demo mode, and stored field names that are not in a request or response.
In neither spec, in a list with a reason for each: 6 MCP transport routes, 2 billing webhooks, `/.well-known`, `/health`,
`/status`, and the docs routes. The other 241 routes go in the dashboard spec, public shares included.
**A route nobody classified lands in the dashboard spec, never in the public one.**

## Change

### Step 1: public docs

- `src/openapi/describe.ts`: one table keyed by `METHOD /path` with tag, summary, credentials, body schema and responses for
  the 15 public routes, plus the excluded list. Handlers are not touched.
- `src/openapi/generate.ts`: lists the routes of the real app and builds the spec. Before importing the server it sets its own
  environment (dummy `MONGO_URI`, so `.env` is never read; no Firebase variables) and replaces `mongoose.connect`.
  - `removeAdditionalStrategy: 'strict'` is required. The default says unknown fields are refused, while Zod ignores them.
  - `effectStrategy` and `pipeStrategy` are `'input'`, so the spec shows what clients send.
  - Drop the `{"not":{}}` alternatives that `.optional().nullable()` produces.
- `src/openapi/public.json`: generated and committed.
- `src/server/docs.ts`: a router with the page, `init.js`, the JSON and the two asset files. It sets its own CSP for `/docs` only:
  `default-src 'none'`, `script-src 'self'`, `style-src 'self' 'unsafe-inline'`, `img-src 'self' data:`, `connect-src 'self'`,
  `base-uri`, `form-action` and `frame-ancestors` `'none'`. Validator badge off. Assets cached for 1 hour, JSON `no-cache`.
- `src/server/index.ts`: `export { app }`, and `app.use('/docs', docsRouter)` before `/health`.
- `package.json`: the two dependencies, and `"openapi": "... src/openapi/generate.ts"`.
- `src/tests/openapi.test.ts`: see Acceptance checks. It must not import `security/setup.ts`, which deletes `MONGO_URI`.

Copy facts from the code, not from the schema's name:
- `/api/ingest/stats` wraps its schema: `{ metrics: ... }` (`src/controllers/vps.ts:97`). An invalid payload answers 500, not 400.
- `/api/ingest/apm` also accepts the older bare array.
- `/api/ingest/logs` has no schema. It takes an object, an array or NDJSON, and processes the first 2,000 entries.
- OTLP accepts JSON only, not protobuf. Link to the OTLP specification for the body.
- `/api/ingest/web` answers the text `ok`, also for bots, which are not counted.
- The limiter adds 401 and 402 to every ingest route except the source map upload.

### Step 2: dashboard docs

- `describe.ts`: a map from route to body schema for the 37 dashboard routes that have one, and 2 query schemas. Add `export` to the
  private schemas; change nothing else in controllers. Path parameters come from the route itself.
- `src/openapi/dashboard.json`: all 241 routes, generated and committed.
- `src/server/index.ts`: `GET /api/docs/dashboard.json` next to `/api/auth` (`:745`), before `dataImportRouter`. `Cache-Control: private, no-store`.
- `frontend/src/pages/dashboard/api-docs.tsx`: loads the two assets from the API host, fetches the spec with the existing `api`
  client and renders it. No new dependency. Demo users see "Sign in to view". Links from the docs pages to `/docs`.

### Step 3: breaking changes

- `.github/workflows/verify.yml`: a second job runs `oasdiff/oasdiff-action/breaking` (Apache-2.0), pinned by commit, on both JSON files,
  comparing with `github.event.before`, or the base branch for a pull request. `fail-on: WARN` (a removed query parameter is only a warning), `review: false` so the spec is not uploaded.
- `.oasdiff.yaml` points `err-ignore` at `harness/api-breaking-changes.md`. **To approve a deliberate break**, add a line there with the
  date, the route, oasdiff's message and the reason. The owner approves it by committing it.
- CI runs after a push to `dev`, so the check that comes before a commit is the snapshot test in `npm run verify`.

### Step 4: responses, after `contract-tests`

- Until then a dashboard response says only: "Shape not documented yet." No status code or shape is guessed.
- The 15 public routes get responses now, because their controllers build them inline and they can be read off the code.
- `contract-tests` checks recordings against the spec. Response schemas are then added area by area from its list of undocumented routes.

## Keeping it honest

`npm run verify` fails when:
- the committed JSON differs from what the code generates (compared as parsed JSON, so line endings do not matter)
- a route under `/api/ingest`, `/api/otlp` or `/api/v1` is not described, or an entry in `describe.ts` matches no route
- the public spec has a path outside those three prefixes, or contains a key prefix, `ownerId` or `x-demo-mode`
- the number of dashboard writes without a described body grows. It starts at about 38 of 75, some of which take no body. Each says "Body not documented yet."

## Compatibility

- No existing route, response, header or validation result changes. `/docs` was a 404 and `/api/docs/dashboard.json` a 401.
- Self-hosted installs get `/docs` on port 5000 too. It lists only what their agents already call. The spec's server is `/`, so it works on any host.
- `contract-tests` excludes the same routes by importing the list from `describe.ts`.
- Memory: two parsed JSON files, expected under 2 MB in the API process. The 39 schemas come to 34 KB.

## Acceptance checks

1. `curl -s -o /dev/null -w "%{http_code}" localhost:5000/docs` gives 200. **Fails today: 404.**
2. `/docs` in a browser lists 15 operations with no CSP error, and only the 4 GET routes have an Execute button. Repeat over plain `http://<LAN address>:5000`.
3. `curl -sI localhost:5000/health` before and after: same headers, CSP included.
4. `/api/docs/dashboard.json`: 401 without a token, 403 with `x-demo-mode: true`, 403 `OTP_REQUIRED` before verification, 200 after. The first three run as tests with stubs.
5. Each of these, tried and reverted, makes `npm run verify` fail and name the route: add a route under `/api/ingest`, remove a described route, make an optional field required.
6. After `npm run openapi` for that last change, the CI job fails, and passes once the line is in `api-breaking-changes.md`.
7. `npm ci --omit=dev && npm run build` layout: the image starts and serves `/docs`, so the JSON reached `dist` and nothing needs a dev dependency.

**Tried in a scratch folder, not in the repo:** Swagger UI 5.36.0 with this CSP renders in headless Edge without violations, and Execute works.
With Helmet's default CSP it also works on localhost, but **not over plain HTTP on a LAN address**: `upgrade-insecure-requests`
sends the assets to HTTPS. That is why `/docs` needs its own CSP.

## Rollback

Revert the step's commit. Nothing is stored and no client depends on it. Removing the `app.use('/docs', ...)` line alone takes the page down.

## Open questions

Answered by the owner on 2026-12-22: both specs are public at `/docs` on the API, so the 401 and 403 checks above no longer apply.

1. **Who may see the dashboard docs?** Recommended: any signed-in, verified customer, marked "internal, may change". The frontend bundle already reveals the routes, and there is no owner or admin role to check. Owner-only needs a list of user ids in the environment.
2. **May self-hosted installs show `/docs` publicly?** Recommended: yes, with no switch to turn it off.
3. **Is Try it out acceptable on the four web analytics GET routes?** Recommended: yes. It runs real queries with the visitor's own key.

## Existing problems found on the way

Not fixed here. Each needs its own decision.

- `src/utils/otlp.ts:28` sends traces and logs to `api.senzor.dev`, hardcoded, and `npm run start:server` always loads it. **Self-hosted installs therefore send their backend telemetry to Senzor's servers**, where it is refused without a valid key.
- `/api/ingest/queue` is missing from `HIGHER_LIMIT_BODY_PATHS` (`src/server/index.ts:261`), so its 5 MB limit never applies. Batches over 1 MB fail with 500 and are lost unless the collector retries.
- NDJSON log batches lose lines after 5,000 and malformed lines without reporting them in `dropped` (`src/middlewares/ndjsonBody.ts:33`).
