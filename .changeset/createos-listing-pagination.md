---
"@computesdk/createos-sandbox": patch
---

Stop capping sandbox listings at 100 (and paused-fork enumeration at 500) by omitting the SDK `limit`, which walks every page by default.
