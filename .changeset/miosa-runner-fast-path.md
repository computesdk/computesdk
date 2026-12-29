---
'@computesdk/miosa': minor
---

Improve MIOSA regional runner latency, throughput, and lifecycle support: cache readiness with a short TTL after create_and_wait with fast exponential backoff polling, use typed buffered `client.exec` with `timeoutMs` when no streaming callbacks are passed, wire native runner `filesystem.exists`/`upload`/`download` directly, widen HTTP/2 receive flow-control windows (4 MiB stream / 8 MiB session / 256 KiB frame) on pooled control-plane sessions, pass create-time `volumes` inline on non-Firecracker `POST /sandboxes` creates with post-create verification and explicit-attach fallback, route OCI `image` and named sizes (`small`/`medium`/`large`) through the regional runner with `400 RUNNER_UNSUPPORTED_REQUEST` fallback, and support runner-native `pause`/`resume` with clean fallback.
