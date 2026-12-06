---
"@computesdk/e2b": patch
---

Stop rejecting valid keys from E2B-compatible backends. The `e2b_` prefix check now only applies to E2B's hosted API: a custom `domain`, `E2B_DOMAIN` or `E2B_API_URL` skips it, and the new `apiKeyPrefix` option sets the expected prefix explicitly (or `false` turns the check off).
