---
"@computesdk/kosa8": patch
---

`extendLifetime(ms)` now moves `delete_after` to `ms` from now, as the SDK contract says, instead of adding `ms` to the old delete time. It never moves it earlier. `instances.lifetime` now declares `unbounded: true`, since a sandbox without `timeout` lives until destroyed.
