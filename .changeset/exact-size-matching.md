---
"computesdk": patch
"@computesdk/platform": patch
"@computesdk/cli": patch
---

Exact sizes on the hosted platform. `sizeMatch: 'exact'` (or `defaults.sizeMatch`) on a `platform()` create or plan places only on providers whose box is exactly the size's vCPU and memory, where a size is otherwise a minimum; `PlatformSizeMatch` is exported. The CLI adds `--size-exact` to `new`, `sandboxes create`, `run`, `route`/`quote`, group creates and `tasks start`, its help lists each size's exact shape, and `route` prints the platform's size note when a minimum pick boots a bigger shape.
