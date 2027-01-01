---
"@computesdk/amber": patch
---

Stream large `copyIn` uploads over keep-alive chunked `Content-Type: application/x-amber-frames` `POST` requests with automatic `101 Upgrade` fallback on older Doors, pipeline zstd upload compression across two `.unref()` worker threads with `2 MiB` Door TLS socket high-water marks, preserve host-keyed idle Door TLS sockets across `destroy()` for reuse by subsequent sandboxes on the same host, and raise `CREATE_BATCH_MOST` to `100`.
