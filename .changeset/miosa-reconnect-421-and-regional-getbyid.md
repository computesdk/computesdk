---
"@computesdk/miosa": patch
---

Fix cross-process reconnects on Miosa sandboxes: fall back to the account API on `421 misdirected` from the regional runner for exec/fs operations on sandboxes with unknown origin, and fall back to the regional runner's `client.get()` in `getById()` and `getInfo()` when the account API returns `404`.
