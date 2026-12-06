---
"@computesdk/runtime": patch
---

Move to the `withruntime` 1.x SDK, and delete the sandbox on `destroy()`. On Runtime 3.0 the old stop left a sandbox paused, its disk kept and billed until someone deleted it, so every destroyed sandbox stayed behind. A sandbox created with no `timeout` is now deleted after 30 minutes, so one a crashed process never destroys does not stay either; `create: { deleteAfterSeconds: 0 }` turns that off. `create`'s older field names (`memoryMiB`, `diskMiB`, `timeoutSeconds`) still work.
