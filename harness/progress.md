# Progress

_Rewritten at the end of each session. Last update: 2026-12-22._

## State

- **Phase 0 (hotfix)** and the **harness** are on `dev`, waiting to be deployed.
- Production still runs `b4d6b21`, without the fixes.
- `npm run verify` passes. The Planner accepted it on the third round.
- `schema-tenant-scope` and `mcp-roles`, which came out of that review, are done, reviewed and committed.

## Before deploying the hotfix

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

- Nothing has run against a real MongoDB or in production. Locks and re-encryption were tested with in-memory stand-ins.
- The MCP fix was tested with the official client behind a simulated proxy, not in an IDE.

## Known limits, accepted in review

- A database error during the 30-second terminal check can close a valid terminal; the user reconnects.
- An owner with many flapping alerts on a dead webhook builds up a queue of their own late notifications. Others are unaffected.
- The query editor samples task, queue, uptime, error and web data unsorted, so a brand-new custom field there can take a while to be listed. Queries on it work.
- MCP keys created before `mcp-roles` keep full read access to their organization. Recreate them to limit them.

## Next

1. Owner: deploy. Then compare the live MCP with the answers recorded before the deploy.
2. `workspace-id-case`: small, but needs a look at production data first.
3. `contract-tests`: needs Docker (WSL2) on the development machine.
4. Then `openapi`, `lint`, `load-baseline`, and `backup-restore` before any database work.
