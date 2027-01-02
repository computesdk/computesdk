---
"@computesdk/boxlite": patch
---

Route every request through a shared `node:http2` session pool (sessions carry concurrent streams, so a small pool absorbs a burst; `BOXLITE_H2=0` or proxy/fetch-stub environments fall back to `fetch`). Response observability relies on the captured `x-cloud-trace-context` id — the same id Cloud Run request logs carry; outbound `traceparent` is no longer sent.

The default image is now `ghcr.io/boxlite-ai/boxlite-agent-node` v0.1.0 (digest-pinned, Debian-based, runs as the non-root `boxlite` user with `/workspace` as the working directory), replacing `node:22-alpine`. Set `image` to keep the previous default.

Import-time and per-instance HTTP/2 pool warmup is restored as a hedge against connection-establishment jitter; the controlled A/B measured the steady-state benefit at noise level (Δ0.7ms). Disable with `BOXLITE_PRECONNECT=0` or `preconnect: false`.

Import-time and per-instance HTTP/2 pool warmup is restored. Benefit is environment-dependent: a stage A/B measured a noise-level Δ0.7ms, while a 2027-01-02 per-request decomposition on prod measured the lazy-session handshake at ~19ms landing in the burst pre-CloudRun phase (per-record blackbox 52.8 → 33.0ms). Disable with `BOXLITE_PRECONNECT=0` or `preconnect: false`.
