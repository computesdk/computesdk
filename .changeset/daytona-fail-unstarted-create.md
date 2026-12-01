---
"@computesdk/daytona": patch
---

`create` fails, and deletes the sandbox, when Daytona has not started it by the end of the create wait, instead of returning a sandbox whose commands all fail with 404 `unknown sandbox`.
