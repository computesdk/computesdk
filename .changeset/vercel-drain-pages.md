---
"@computesdk/vercel": patch
---

Drain every sandbox and snapshot page in `list()`. `VercelSandbox.list` and `VercelSnapshot.list` resolve to paginators, so reading `.sandboxes` or `.snapshots` returned only the first page; use `toArray()` so `list()` sees every page.
