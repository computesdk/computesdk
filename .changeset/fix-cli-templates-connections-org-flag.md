---
"@computesdk/cli": patch
---

Fix `--org <slug>` flag handling on `compute templates` and `compute connections` (and their `compute instances` aliases) so `--org` works both before and after subcommands without being silently dropped.
