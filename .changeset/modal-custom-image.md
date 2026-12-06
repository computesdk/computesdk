---
"@computesdk/modal": patch
---

Boot a Modal sandbox from the caller's `image`. `create({ image })` now loads that registry image and only falls back to `node:22` when no `image`, `templateId` or `snapshotId` is given; `image` is a provider-level option and is no longer forwarded as an unknown Modal create parameter.
