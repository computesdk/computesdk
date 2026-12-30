---
"@computesdk/kernel": patch
---

Keep `keepAlive: true` browsers awake for 5 minutes after the client disconnects, in line with how other adapters handle `keepAlive`. It now also sets `standby_idle_timeout_seconds` to 300, the longest delay the API accepts, so reconnecting in that window doesn't wait for the browser to wake. After that it stays reconnectable until `timeout_seconds` elapses, as before.
