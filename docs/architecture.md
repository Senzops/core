# Architecture

```
agents, SDKs, OTLP -> /api/ingest, /api/otlp -> BullMQ (Redis) -> worker -> MongoDB
dashboard, MCP, public API -> controllers -> MongoDB
worker cron -> polls customer databases, queues, Firebase and URLs; evaluates alerts
browser terminal <-> Socket.IO <-> agent on the customer's server
```

The API and the worker are two processes in one container (`npm start`). Without `REDIS_QUEUE_URL`,
ingest is processed inside the API process instead.

## Authentication

| Caller | Checked by |
|---|---|
| Dashboard | Firebase token, then one-time code (`requireOtpVerified`), then workspace (`resolveWorkspace`), then role (`enforceOrgPermissions`) |
| Demo visitor | `x-demo-mode` header: GET only, as `DEMO_USER_ID`. **Not authenticated**: treat as public. |
| Agents and SDKs | Per-service key |
| MCP | Hashed key, read-only tools |
| Public share | Token pinned to one dashboard (`shareAuth`) |

## State held only in memory

Running a second API instance needs these moved to Redis first: connected agents
(`services/socket.ts`), rate limits (`express-rate-limit`), API-key and plan caches, usage counters,
and legacy MCP SSE sessions.

Running a second worker needs the same for pending alert notifications (`services/deliveryQueue.ts`).

## MCP

Stateless Streamable HTTP. `GET` and `DELETE` return 405 on purpose. Answering GET opens a silent
stream that the proxy kills after about two minutes, and clients then mark the server as failed.
