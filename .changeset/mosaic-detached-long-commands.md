---
"@computesdk/mosaic": patch
---

Run long `runCommand` calls (`timeout >= 60_000` ms, non-background) via Mosaic's durable process API (`POST /v1/sandboxes/{id}/processes` + polling `/logs` and `/processes/{id}`) with idempotent starts and bounded transient-error retries so dropped HTTP connections do not abort long-running commands.
