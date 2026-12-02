---
"@computesdk/groundbox": patch
---

Use `@groundbox/sdk` 0.6. Files over 16 MiB are uploaded in parts, so writing a large file no longer fails (a single request over 32 MiB is refused before it reaches the API).
