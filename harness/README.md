# Harness

How work gets done on Senzor. It is versioned here because most of the work is in this repo, and
installed at the workspace root so that it applies to every Senzor repo.

| File | What it is for |
|---|---|
| `workspace/CLAUDE.md` | Rules for all repos. `npm run harness:sync` copies it and the agents to the parent folder. |
| `feature_list.json` | The work, in order. The only source of truth for status. |
| `plans/` | One plan per feature |
| `rubric.md` | What the reviewer checks |
| `progress.md` | Current state and handoff. Rewritten, not appended to. |

## Workflow

`planner` -> user approves -> `developer` -> `reviewer` -> (`planner` again for auth, tenancy, billing, migrations) -> user commits

Status goes `todo` -> `in_progress` -> `review` -> `passing`. One feature is `in_progress` at a time, and
`passing` needs evidence: the command that was run and its result. `npm run harness:check` enforces both.

## Ending a session

- `npm run verify` passes, or `progress.md` says exactly what fails
- `feature_list.json` and `progress.md` match reality
- This repository is public: security problems that are not fixed yet go in `SECURITY-NOTES.local.md` in the workspace root
- No temporary files, debug output or secrets in `git status`
