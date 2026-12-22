# Progress

_Rewritten at the end of each session. Last update: 2026-12-22._

## State

- **Phase 0 (hotfix)** and the **harness** are deployed (`83c1df6`, 2026-12-22).
- Checked on production after the deploy, read-only over MCP: all 38 recorded calls work, GET answers 405, a client idle for 150 s keeps working, task keys are gone from responses, all collectors report.
- `npm run verify` passes. The Planner accepted it on the third round.
- `schema-tenant-scope` and `mcp-roles`, which came out of that review, are done, reviewed and committed.

- `hotfix-trace-scope` is live (`0f3d744`, part of the deployed `ddd655b`): trace errors, task run and RUM trace detail returned any customer's data by id.
- **Phase 1 is complete** and pushed (owner's go-ahead, 2026-12-22): `openapi`, `contract-tests`, `outbound-private-targets`, `lint`, `load-baseline`, and the fix `invitation-details-401`, together with the invitation page in `console` and `ENCRYPTION_KEY` in the self-hosting Compose file.
- Swagger: one page at `/docs` on the API, nothing in the frontend, open to everyone (owner's decisions).
- `contract-tests` differs from its plan: no `ajv` and no `pending.json`, because all routes were recorded at once and the response docs are generated from the recordings. `CONTRACT_ROOT=<checkout>` runs the recordings against another version of the backend: do that with the old one before replacing something.
- `outbound-private-targets` is a setting, `BLOCK_PRIVATE_MONITOR_TARGETS`. Run `check:stored` before switching it on: it lists the monitors that would stop.
- **Pushing (owner, 2026-12-22):** commit locally and push in batches. Every push needs the owner's go-ahead.

## Deploying the hotfix (done; kept for self-hosted installs)

1. Set `ENCRYPTION_KEY` in Coolify if it is not set (`openssl rand -hex 32`), and back it up. **The API and worker refuse to start without it.** If it is already set, do not change it.
2. Deploy. Values encrypted with the old built-in key stay readable.
3. In the container, run `node dist/scripts/checkStoredConfig.js` (read-only) and `node dist/scripts/reencryptSecrets.js` (dry run). Add `--apply` to the second one only when the release is known to be good: see Rollback.
4. Alert webhooks to private addresses stop working. Self-hosters who need them set `ALLOW_PRIVATE_WEBHOOK_TARGETS=true`.
5. Alert conditions and widgets using an operator outside the allow-list in `src/utils/mqlGuard.ts` stop evaluating, with a log line. `checkStoredConfig.js` lists them.
6. `NODE_ENV` unset now counts as production, so installs outside Docker need `ENCRYPTION_KEY` too.
7. Organization roles now apply: viewers cannot change anything, members cannot delete, and only owners can change billing.
8. Release note (`mcp-roles`): new organization MCP keys read only what their creator can read, and stop working when the creator leaves. Existing keys are unchanged.

## Rollback

- The previous version accepts only a 32-character `ENCRYPTION_KEY`. With 64 hex digits its database, queue and Firebase monitoring fails, so do not restart it with the new key.
- Before `--apply`: redeploy the old commit and remove `ENCRYPTION_KEY`. Only connections saved since the deploy need to be entered again.
- After `--apply`: the old version cannot read the stored connections. Fix forward.

## Not verified

- Whether `reencryptSecrets.js --apply` has been run. It needs the owner's explicit permission.
- Roles, terminal and re-encryption were not tested on production by an agent.
- The MCP fix was tested with the official client, not in an IDE.

## Known limits, accepted in review

- A database error during the 30-second terminal check can close a valid terminal; the user reconnects.
- An owner with many flapping alerts on a dead webhook builds up a queue of their own late notifications. Others are unaffected.
- The query editor samples task, queue, uptime, error and web data unsorted, so a brand-new custom field there can take a while to be listed. Queries on it work.
- MCP keys created before `mcp-roles` keep full read access to their organization. Recreate them to limit them.

## Found while planning, not fixed

- **This repository is public.** Security problems that are not fixed yet are listed in `SECURITY-NOTES.local.md` in the workspace root, never here.
- `src/utils/otlp.ts` hardcodes `api.senzor.dev`, so self-hosted installs send their backend traces and logs there.
- `/api/ingest/queue` is not in `HIGHER_LIMIT_BODY_PATHS`, so batches over 1 MB are refused despite the 5 MB limit.
- Bad input often answers 500 instead of 400. The recordings keep that as it is.
- `POST /api/user/sync` does not create the free plan. The first read of `/api/billing/subscription` does, and until then ingest answers 402.
- Changing an alert condition deletes it and inserts a new one (`alerts.ts:292`): a failure in between loses it.
- More in the last section of each plan.

## Next

1. Read the first runs of the `verify` and `api` workflows. `api` checks nothing for `dashboard.json` the first time, because there is no earlier version.
2. After the deploy: open `/docs`, accept an invitation, run `check:stored`.
3. `workspace-id-case` and the items in `SECURITY-NOTES.local.md`.
4. Phase 2, starting with `backup-restore`. No migration runs without the owner's explicit permission.
