# 0003: User-written queries become SQL

2026-12-22. Requested by the project owner. Replaces the earlier plan to translate MongoDB queries (MQL) at run time.

**Decision.** Users write SQL in widgets, live preview and alert conditions. Every stored MQL query is converted to SQL once.

**Making user SQL safe.** Text checks alone are not enough, so the database enforces isolation:

- A separate ClickHouse user, read-only, granted `SELECT` on a few `v_*` views and nothing else: no system tables, no table functions (`url`, `s3`, `remote`, `file`).
- The views filter by tenant through a row policy. The server sets the tenant for each query, and the user's settings profile forbids changing it.
- Limits on time, memory, rows read and rows returned, per query and per tenant.
- One `SELECT` per query, checked with a parser, so mistakes get a useful message.

**One dialect.** Everything users can query is exposed through ClickHouse, including error groups, which are copied there. Users never need to know which store holds what.

**Converting stored queries.**
1. Inventory every place MQL is stored: widgets, alert conditions, and configuration exports, which must stay importable.
2. A converter handles the operators `src/utils/mqlGuard.ts` allows. Anything it cannot convert is listed and done by hand.
3. Run both versions on the same data and compare results. A query switches only when they match.
4. The original MQL is kept beside the SQL.

**Order.** The SQL editor ships only once the target data is in ClickHouse. Until then MQL keeps working.
