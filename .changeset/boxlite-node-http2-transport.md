---
"@computesdk/boxlite": patch
---

Route every request through a shared `node:http2` session pool (sessions carry concurrent streams, so a small pool absorbs a burst; `BOXLITE_H2=0` or proxy/fetch-stub environments fall back to `fetch`). Response observability relies on the captured `x-cloud-trace-context` id — the same id Cloud Run request logs carry; outbound `traceparent` is no longer sent.

The default image is now `ghcr.io/boxlite-ai/boxlite-agent-node` v0.1.0 (digest-pinned, Debian-based, runs as the non-root `boxlite` user with `/workspace` as the working directory), replacing `node:22-alpine`. Set `image` to keep the previous default.

Import-time and per-instance HTTP/2 pool warmup is restored: a burst arriving at a cold pool pays the connection handshake on every request (measured ~19ms per create at p50, per-record 52.8 → 33.0ms), so the pool is opened ahead of the first request instead. The import-time dial targets `BOXLITE_API_URL` when set. Disable with `BOXLITE_PRECONNECT=0` or `preconnect: false`.
