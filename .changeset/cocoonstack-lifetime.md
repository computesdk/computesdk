---
"@computesdk/cocoonstack": patch
---

Declare the sandbox lifetime: a 5 minute claim lease by default, 24 hours at most, not extendable. A configured `ttlSeconds` is now capped at 24 hours too.
