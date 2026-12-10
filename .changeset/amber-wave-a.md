---
"@computesdk/amber": patch
---

Add validated non-root sandbox user (`person`) support with confirmed/lazy per-sandbox home resolution, explicit `pause()`, polling/zero-RTT `waitUntilPaused()`, and `resume()` controls, 1-RTT inline session binding on create and fork, non-blocking bounded Door teardown on `destroy()`, optional parent-directory creation on `copyIn`, and raise the default control-plane and Door request timeout from `30s` to `120s` for high-concurrency burst workloads.
