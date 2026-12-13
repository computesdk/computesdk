---
"@computesdk/superserve": minor
---

A timeout no longer becomes Superserve's auto-pause `timeoutSeconds`: in ComputeSDK a timeout ends a sandbox, and pausing is separate. Pass `timeoutSeconds` / `idleTimeoutSeconds` explicitly for Superserve's pause timers. `getById()` no longer resumes a paused sandbox; it returns it paused, and it wakes on `resume()` or its first command or file call.
