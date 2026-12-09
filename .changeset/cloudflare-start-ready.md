---
"@computesdk/cloudflare": patch
---

Cloudflare supports `xl`, `2xl` and `3xl` (20 GB disk) through the bridge Worker. The bridge's `start()` now waits until the container answers a command, so a start over the account's per-instance limit fails the create with Cloudflare's error instead of returning a sandbox whose container never started. Redeploy the bridge Worker to use the larger sizes; an older bridge or a direct `sandboxBinding` refuses them before creating anything.
