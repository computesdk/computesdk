---
"@computesdk/upstash": patch
---

Stop sending a create `timeout` as the Upstash SDK's HTTP request timeout. An ephemeral box now gets it as its `ttl` (whole seconds, at most 3 days); a default box, which takes no lifetime, ignores it.
