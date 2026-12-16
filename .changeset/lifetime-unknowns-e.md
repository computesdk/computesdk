---
"@computesdk/orble": patch
"@computesdk/pethost": patch
"@computesdk/promigence": patch
"@computesdk/quilt": patch
"@computesdk/runtime": patch
"@computesdk/sandbox-cli": patch
---

Resolve unknown sandbox lifetimes. Orble, Pethost, Quilt, Runtime and sandbox-cli now declare an unbounded lifetime, and Promigence declares a 24 h maximum (1 h on Pay as you go). Pethost's `timeout` is now the sandbox lifetime (`deleteAfterSeconds`); the idle-delete timer moves to the new `idleTimeout`. Promigence no longer bounds commands by the config's lifetime `timeout` (a command without `timeout` is not killed) and reports a foreground command killed at its timeout as 124. Quilt no longer uses `timeout` as its operation poll deadline (new `operationTimeoutMs`) and runs commands over 10 minutes through the shell tier. Runtime adds pause/resume and sends a `timeout` past ten years as no lifetime. sandbox-cli adds `extendLifetime` and pause/resume, and reports timed-out commands as 124.
