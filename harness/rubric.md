# Review rubric

Any **no** in 1-4 means REVISE or BLOCK. 5-6 are REVISE at most.

1. **Behaviour.** Does every acceptance check pass when the reviewer runs it? Would the new test fail without the change?
2. **Compatibility.** Are response shapes, status codes, stored documents, SDK payloads and self-hosted installs unchanged unless the plan says otherwise?
3. **Isolation and access.** Is every query scoped by `ownerId`? Is untrusted input (body, query, header, socket payload) type-checked before it reaches a query? Can a secret reach a response, a log or MCP?
4. **Failure.** What happens on a retry, a crash halfway, two workers at once, or the database being down? Can accepted data be lost or counted twice?
5. **Cost.** Any new unbounded query, per-request lookup on an ingest path, or growing in-memory map?
6. **Clarity.** Is it the smallest change that does the job, in the style around it, with nothing unused?

**Changes to auth, tenancy, billing or data migration also need a planner review**, after the reviewer accepts.
