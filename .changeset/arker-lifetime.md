---
"@computesdk/arker": patch
---

Add `extendLifetime(ms)`, which moves a sandbox's deletion rule to `ms` from now, and declare that a sandbox without a `timeout` lives until it is destroyed.
