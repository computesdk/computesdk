---
"@computesdk/vercel": patch
---

Drain every sandbox and snapshot page in `list()`. `VercelSandbox.list` and `VercelSnapshot.list` resolve to paginators, so reading `.sandboxes` or `.snapshots` returned only the first page; use `toArray()` so `list()` sees every page. Sandbox lookups are bounded to 8 concurrent requests, and failures other than a vanished (404) sandbox now propagate instead of silently dropping entries.
