---
"@computesdk/e2b": patch
---

A command killed at its `timeout` returns `timedOut: true` with its exit code 124 and the output it wrote, so it can be told from a command that exits 124 on its own.
