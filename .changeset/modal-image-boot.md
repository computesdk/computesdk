---
"@computesdk/modal": patch
---

Honor the universal `image` create option. `instances.create({ image })` now boots
from that registry image instead of silently falling back to the default
`node:22`. Precedence is `snapshotId`, then `templateId`, then `image`.
