---
"@computesdk/cli": patch
---

Add sandbox lifetimes to the CLI. `compute instances extend [id] --for 2h | --to 6h` keeps a running instance alive longer. `--min-lifetime <duration>` on `new`, `create`, `run` and `route` places only on providers that keep a sandbox running that long. `compute {instances,actions} settings set --min-lifetime <duration|none>` sets the org's routing rule, and `settings` shows it. `settings` also labels the promo pool's `free` strategy, and `route` prints the hold's duration as `72h` instead of raw ms.
