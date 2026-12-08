---
"@computesdk/k8s": patch
---

Honour `create({ image })`. A create-time image now overrides the provider's `image` and the runtime default, so one provider can boot sandboxes from different images instead of being fixed at configuration time.
