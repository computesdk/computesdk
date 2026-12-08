---
"@computesdk/e2b": patch
---

Declare disk on every E2B size. E2B sets disk by plan rather than by template, so each size reports the team's `diskMiB`: 10 GiB (the Hobby amount every team gets at least) by default, or the value passed in config, such as `diskMiB: 20480` for a Pro team. Disk-aware routers no longer skip E2B for lack of a disk figure.
