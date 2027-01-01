---
'@computesdk/mosaic': patch
---

Raise default `maxConcurrentRequests` from 32 to 128 so high-concurrency bursts do not queue behind client-side request throttling.
