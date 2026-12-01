---
"@computesdk/namespace": patch
"@computesdk/run-cloud": patch
"@computesdk/promigence": patch
---

`getById` returns null for a sandbox the provider has already torn down but still answers lookups for: a Namespace instance with `destroyedAt` set (a box that failed during boot stays `ERROR`), a Run Cloud sandbox in `destroyed`/`interrupted`/`failed`, and a Promigence sandbox in `ended`.
