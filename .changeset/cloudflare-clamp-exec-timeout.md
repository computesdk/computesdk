---
'@computesdk/cloudflare': patch
---

Clamp an execution `timeout` above 15 minutes to 15 minutes instead of failing. Cloudflare stops commands at that ceiling anyway. A `timeout` of 0 or less still throws.
