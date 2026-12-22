# Load baseline

`npm run load` starts the real server and queue consumers with MongoDB 7 and Redis in Docker, sends a fixed amount of telemetry over 50 connections and counts what was stored. It fails when an event is refused or lost. Use it before and after a change to storage or ingest, on the same machine: these numbers say nothing about production hardware.

2026-12-22, commit `201399e`, Windows 11 laptop, Docker limited to 4 CPUs and 3 GB. Three runs.

| | Requests/s | p50 ms | p99 ms | Stored events/s | Sent events | Lost |
|---|---|---|---|---|---|---|
| Traces (20 per request, 5 spans each) | 83 to 84 | 543 to 567 | 864 to 930 | 736 to 741 | 30,000 | 0 |
| Logs (50 per request) | 110 to 113 | 432 to 445 | 605 to 620 | 3,925 to 4,013 | 50,000 | 0 |
| Page views (1 per request) | 171 to 195 | 248 to 266 | 351 to 440 | 170 to 194 | 5,000 | 0 |

| Dashboard page over that data | p50 ms | Slowest ms |
|---|---|---|
| APM service, 3 hours | 26 to 30 | 50 to 80 |
| Log search for a word, 3 hours | 278 to 292 | 336 to 402 |
| Website, 24 hours | 52 to 54 | 60 to 94 |

A difference below about 15% is noise.
