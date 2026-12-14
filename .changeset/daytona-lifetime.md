---
"@computesdk/daytona": patch
---

Add `extendLifetime` to the Daytona v2 and v0 providers: it resets the sandbox deadline to the given time from now. `daytona-v0` now declares that its sandboxes have no deadline unless created with a `timeout`.
