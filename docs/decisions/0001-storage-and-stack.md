# 0001: Storage and stack

2026-12-22. Accepted by the project owner.

**Decision**
- Telemetry moves to self-hosted ClickHouse, relational data to PostgreSQL. Redis stays. MongoDB is retired last.
- The backend stays on TypeScript and moves from Express to Fastify. Only ingest may be ported to Go, and only if tuned Node misses 1,000 requests/s sustained with p99 under 100 ms on at most 4 cores.

**Why.** The API averages about 3 requests/s and the server is nearly idle. The cost is storage shape: wide, append-only events stored row by row in 412 GB.

**Rejected**
- *Tinybird:* usage-billed, and would end self-hosting.
- *DuckDB in the API process:* competes with the API for memory and duplicates ClickHouse.
- *Full Go rewrite:* changes 257 routes and the database at once, for a process using 4% of one core.
