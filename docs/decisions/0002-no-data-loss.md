# 0002: No data is lost in the migration

2026-12-22. Required by the project owner.

**Decision.** For every collection moved:

1. A backup is restored somewhere else and checked **before** the first write to the new store.
2. MongoDB stays the source of truth during dual-write. A failed write to the new store never fails or drops the request: it stays in a durable queue and is retried, then parked and alerted on, never discarded.
3. Backfill is resumable and safe to repeat. Rows keep their original ids.
4. Counts **and** checksums match per tenant per day before reads switch. A mismatch stops the migration.
5. Reads switch by flag. After 7 clean days MongoDB writes stop, but its data is kept.
6. Dropping a MongoDB collection needs the owner's explicit yes for that collection.

Fields the new schema does not know are kept in a JSON column, not dropped.

**Consequence.** The earlier idea of sampling Senzor's own telemetry or shortening its retention is off unless the owner approves it separately. Normal plan-based expiry continues on both stores.
