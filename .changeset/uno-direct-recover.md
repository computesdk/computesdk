---
"@computesdk/uno": patch
---

A small file sent straight to the machine's server is tried once more when its connection is lost, and after a single failure the direct channel is used again within seconds instead of a minute.
