# Load baseline

`npm run load` starts the real server and queue consumers with MongoDB 7 and Redis in Docker, sends a fixed amount of telemetry over 50 connections and counts what was stored. It fails when an event is refused or lost.

**Before and after a change to storage or ingest, run both versions one after the other on the same machine**, three times each: `CONTRACT_ROOT=<checkout of the old version> npm run load`, then `npm run load`. The table below only shows the order of magnitude. The same code on the same laptop was up to 1.7 times faster an hour later, and none of this says anything about production hardware.

2026-12-22, Windows 11 laptop, Docker limited to 4 CPUs and 3 GB. Lowest and highest of five runs in two sessions.

| | Requests/s | p50 ms | p99 ms | Stored events/s | Sent events | Lost |
|---|---|---|---|---|---|---|
| Traces (20 per request, 5 spans each) | 83 to 125 | 375 to 567 | 646 to 930 | 736 to 1,065 | 30,000 | 0 |
| Logs (50 per request) | 110 to 176 | 269 to 445 | 426 to 620 | 3,925 to 6,363 | 50,000 | 0 |
| Page views (1 per request) | 171 to 287 | 170 to 266 | 212 to 440 | 170 to 285 | 5,000 | 0 |

| Dashboard page over that data | p50 ms | Slowest ms |
|---|---|---|
| APM service, 3 hours | 20 to 30 | 41 to 80 |
| Log search for a word, 3 hours | 189 to 292 | 202 to 402 |
| Website, 24 hours | 37 to 54 | 45 to 94 |
