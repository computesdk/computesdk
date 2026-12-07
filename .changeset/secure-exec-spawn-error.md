---
"@computesdk/secure-exec": patch
---

Handle spawn failures in the command executor. A command that is not installed no longer crashes the host process with an unhandled `error` event; it reports the error on stderr and exits with code 127.
