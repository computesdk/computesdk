---
'@computesdk/miosa': minor
---

Improve MIOSA regional runner latency, throughput, and lifecycle support: cache readiness after create_and_wait with fast exponential backoff polling, prefer warm buffered exec when no streaming callbacks are passed, wire native runner filesystem.exists, prefer pooled HTTP/2 streaming file upload/download when available in @miosa/sdk, warm the account API HTTP/2 pool alongside the regional runner, allow built-in Ubuntu OCI images and named sizes (small/medium/large) on the regional runner with automatic fallback, and support runner-native pause/resume with route-unsupported fallback.
