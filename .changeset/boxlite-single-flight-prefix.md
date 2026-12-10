---
'@computesdk/boxlite': patch
---

Single-flight prefix discovery: `resolvePrefix` now caches the in-flight promise instead of only the resolved value, so concurrent cold-cache callers share one `GET /v1/me` instead of stampeding it inside the timed create window (burst concurrency 100 previously fired up to 100 simultaneous discovery requests). Failed discoveries evict the cached promise so the next caller retries.
