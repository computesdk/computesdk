---
"@computesdk/lightning": patch
---

Lightning instances support `extendLifetime(ms)` through `extendTimeout`, adding only the time needed to reach now + ms from the sandbox's `createdAt` + `timeout`.
