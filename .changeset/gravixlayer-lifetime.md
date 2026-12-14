---
"@computesdk/gravixlayer": patch
---

Add `extendLifetime`, which sets a new timeout on a runtime that has one. The provider now declares that runtimes run until destroyed unless created with a `timeout`.
