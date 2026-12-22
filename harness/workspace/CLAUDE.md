<!-- Installed by `npm run harness:sync` in backend/. Edit backend/harness/workspace/CLAUDE.md, not this copy. -->
# Senzor workspace

Observability SaaS, live at senzor.dev. Each folder is its own git repository.

| Folder | What it is |
|---|---|
| `backend` | API, ingest and workers (TypeScript, Express, MongoDB, Redis). Read `backend/CLAUDE.md`. |
| `frontend` | Dashboard (Next.js) |
| `agent-ts`, `agent-py` | Server agents. They run privileged on customers' hosts. |
| `apm-node`, `apm-worker`, `web-agent` | SDKs embedded in customers' applications |
| `senzops` | Self-hosting guide and Docker Compose file |

## Rules

1. **This is production.** Never break an existing response, SDK payload, stored document or self-hosted install. Old agents and SDKs stay in the field for years.
2. **Never lose customer data.** Nothing is dropped, sampled, shortened or overwritten without the user's explicit yes for that specific data.
3. **Propose, then build.** Non-trivial work starts with a plan the user approves.
4. **Use the workflow** in `backend/harness/README.md`: `planner`, then `developer`, then `reviewer`.
5. Work on `dev`. Never create feature branches or worktree branches. Never push, deploy, run a migration or touch production data without explicit permission for that specific action. Never commit unless asked. Never read or print `.env*` values.
6. Report what was run and what it returned. Say plainly what was not verified.

Start at `backend/harness/progress.md`. Decisions are in `backend/docs/decisions/`.
