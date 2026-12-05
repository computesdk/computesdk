---
"@computesdk/cli": patch
---

Remove `--resources` from `compute actions settings set` and `compute instances settings set`, and the `resources` rows from `settings`. The platform dropped per-provider BYOK sizes: the org's own keys boot the routed size, as managed accounts do.
