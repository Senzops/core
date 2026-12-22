# contract-tests

**Goal.** Record how every API route answers today, against a real MongoDB and Redis, and fail the build
when an answer changes. The tests speak HTTP only, so the same recordings can be run against a replacement server.

**Order.** Built after `openapi`. No database migration starts before phase 1, including this, is complete.

**Out of scope.** Fixing what the recordings reveal, Socket.IO, cron jobs, load, and successful
connections to PostgreSQL, MySQL, Kafka or RabbitMQ (only their failure answers are recorded).

## Current behaviour

- `src/server/index.ts` listens on import and exports nothing. It reads `.env` only when `MONGO_URI` is unset (`:180`).
- Existing tests stub the models. No test sends HTTP through the real middleware order to a database.
- Ingest answers first and writes later through BullMQ. `startQueueWorkers()` in `src/worker/processors.ts` starts the consumers without the cron jobs.
- Database, Firebase, uptime and incident data is written only by cron jobs, so it cannot be seeded over HTTP.
- 267 routes at `83c1df6`. No count is hardcoded, because `openapi` adds some.

## Blocker: fix first, as its own feature

Three routes return another customer's data to anyone who knows a service id and a trace or run id.
`x-demo-mode: true` is enough, so no login is needed. Confirmed with stubbed models; the MCP tools call the same code.

| Route | Unscoped query |
|---|---|
| `GET /api/apm/:id/trace/:traceId/errors` | `src/controllers/error.ts:178` |
| `GET /api/task/:id/run/:runId` | `src/controllers/task/stats.ts:202` |
| `GET /api/rum/:id/trace/:traceId` | `src/controllers/rum/stats.ts:171` |

The harness refuses to record a leak (see Negative cases), so these routes cannot pass until fixed.

## Change

No file that runs in production changes. Everything is in `src/tests/contract/`, plus `package.json` and docs.

| File | Job |
|---|---|
| `run.ts` | Starts containers, server and consumers, runs the suites, compares, cleans up |
| `preload.ts` | Loaded with `--require` into the unmodified server: clock, network guard, matched-route report |
| `consumers.ts` | Connects to MongoDB and calls `startQueueWorkers()` |
| `outside.ts` | Local stand-in for Firebase, Resend, Dodo and Paddle |
| `client.ts` | Sends requests, runs the negative cases, normalises |
| `seed.ts` | The only direct database writes, for data that cron jobs produce |
| `suites/*.ts`, `recordings/*.json` | One pair per domain |

**Server.** Started as a child process with an environment built from scratch: never the developer's
variables, never `.env`. `CONTRACT_SERVER` and `CONTRACT_CONSUMERS` replace the two commands for a new server.

**Identity.** The Firebase SDK's own `FIREBASE_AUTH_EMULATOR_HOST` points at `outside.ts`, and tests send
unsigned tokens. Tried with the installed version: a valid token passes and an expired one is refused.
The one-time code is real: `RESEND_BASE_URL` also points at `outside.ts`, which reads the code from the email.
Plans are activated with signed Dodo webhooks.

**Network.** The preload allows connections only to the ports of this run. `fetch` to any other host goes to
`outside.ts`, which records it as part of the case. Other connections and DNS lookups fail and fail the run.
`consumers.ts` does not start the AI worker, so Gemini is never called.

**Time.** `Date` is fixed at one instant in both processes and moves only when a suite says so. Timers stay
real. Buckets and expiry dates are therefore exact. `TZ=UTC`, and MongoDB's TTL cleanup is switched off.

**Ids.** Random ids and keys become labels named after the case that created them, such as
`<id vps.create>`, so adding a case does not renumber the others, and a wrong reference still shows.

**Recorded per case.** Status, an allowlist of headers (content type, disposition, cache, rate limit, CORS,
`Allow`, `Retry-After`), outgoing calls, and the full body with exact values. CSV and NDJSON are kept as lines.
- Floats match within 1e-9 relative. Key order is ignored; array order is not, so seeds avoid ties.
- Masked to a type, each listed with a reason: `currentMonthBytes` (flushed every 10 s) and live database operations.
- `GET /status` is random by design: only its keys and possible statuses are checked.

**Negative cases, sent automatically for each route that has them:** no credentials, another tenant with the
same plan, malformed id, empty body. Suites add wrong types, organization roles, revoked shares and one 429.
Each tenant's data carries a marker. **Another tenant's marker in a response always fails and cannot be recorded.**

**Rate limits.** Each request uses its own `X-Forwarded-For` address, so no limiter is turned off.

## Recordings and the spec check each other

1. Routes in the spec must equal routes with a successful recording, in both directions. The preload reports which route really answered, so a shadowed route does not count.
2. Each recorded response is validated against the spec's schema for that route and status. Where the spec has none, the route goes on a committed list that may only shrink.
3. Successful recorded requests must also satisfy the spec's request schema.
4. When they disagree, the running server is right and the spec is corrected.

One function reads the spec, assuming only OpenAPI 3 in JSON. If `openapi` splits it into public and private
documents, their union is used. Validation uses `ajv`, already in the lockfile, as a dev dependency,
unless `openapi` brings its own validator.

`openapi` lands before the recordings exist, so step 4 also runs them against `83c1df6`, unpacked with
`git archive` into a temporary folder. Every difference must be explained.

## Updating a recording

`npm run contract -- --update <suite>` rewrites files and prints the routes that changed. It is refused in CI.
The reviewer reads the JSON diff, and each changed route must be named in that feature's plan under Compatibility.

## Without Docker

`npm run verify` gains `npm run contract` as its last step. Without Docker it prints
`CONTRACT TESTS NOT RUN` and exits 1. `npm run verify:no-docker` runs the rest and says what it skipped; it
does not count as evidence for `passing`. CI uses the same command, since GitHub's Ubuntu runners include Docker.

## Docker on the development machine

Recommended: **Docker Engine inside WSL**.

| | Docker Engine in WSL | Docker Desktop |
|---|---|---|
| Licence | Apache 2.0 | Free below 250 employees and $10M revenue |
| Requirements | WSL 2, installed | 8 GB RAM; its page lists Windows Pro, Enterprise and Education for WSL 2, not Home |
| Overhead | Only the Linux VM, stopped when idle | Adds a desktop app and its own VM |

- `wsl --install Ubuntu-24.04 --location E:\WSL\Ubuntu`, then Docker's apt packages
- `%UserProfile%\.wslconfig`: `memory=2GB`, swap file on E:. This applies to every WSL distribution.
- The runner uses `docker` if present, otherwise `wsl docker`. Containers run in the foreground, which keeps WSL awake, with memory limits and data in RAM. They bind to 127.0.0.1 on random ports.

Sources: [Docker Desktop](https://docs.docker.com/desktop/setup/install/windows-install/),
[Docker Engine](https://docs.docker.com/engine/install/ubuntu/), [WSL settings](https://learn.microsoft.com/en-us/windows/wsl/wsl-config)

## Steps, each reviewed on its own

1. Runner, preload and the `vps` suite. Proves the fixed clock works with BullMQ. Unrecorded routes are listed in `pending.json`.
2. Domains fed by ingest: APM, RUM, tasks, AI, logs, OTLP, web, queues, errors.
3. Seeded domains: uptime, boards, databases, Firebase, alerts.
4. Everything else: auth, organizations, billing, import and export, views, shares, and MCP with every tool called once. Then the comparison with `83c1df6`.
5. `pending.json` must be empty, the spec checks are switched on, `verify` includes the run, docs updated.

## Compatibility

Responses, stored data, SDKs and self-hosted installs: no change. Contributors need Docker for `verify`.

## Acceptance checks

- `npm run contract` exits 0 twice in a row with no diff, in under 2 minutes. **Fails today: no such script.**
- Each of these, tried and reverted, exits 1 and names the route: rename a response field, change a sum in a stats query, add a route, delete a recording.
- Removing `ownerId` from the query in `getVpsStats` fails, also with `--update`.
- A request to an outside host from a controller fails the run.
- With Docker stopped, `npm run verify` exits 1 and prints `CONTRACT TESTS NOT RUN`.
- No containers remain after a pass, a failure or Ctrl+C. CI passes on Ubuntu with the same recordings.

**Rollback.** Revert the commits. To unblock work quickly, remove `npm run contract` from `verify`.

## Existing problems the recordings would keep

Recorded as they are, then fixed separately so that each fix shows as a reviewed diff:

- Bad input answers 500 instead of 400 on many dashboard routes: Zod errors, malformed ids and malformed JSON all reach `errorHandler`.
- Logs list, facets and export ignore `end`, although the list reports it as applied (`src/controllers/logs/index.ts:125`, `:383`).

Not visible in a recording, but found on the way:

- Editing an alert condition deletes it and then inserts it again; a crash in between loses it (`src/controllers/alerts.ts:292`).
- If the database fails during web ingest, the request is never answered (`src/controllers/web/webIngest.ts:93`).

## Open questions

1. **Blocks recording three routes:** may the leaks above be fixed first, as their own feature? Recommended.
2. Is Docker Engine in WSL on E: with a 2 GB limit approved?
3. Which MongoDB and Redis versions does production run? The plan assumes `mongo:7.0`, as in the self-hosted file, and `redis:7`.
