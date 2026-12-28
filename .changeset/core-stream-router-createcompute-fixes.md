---
"computesdk": patch
"@computesdk/provider": patch
---

- Fix `emitProcessDiff` corrupting multi-byte UTF-8 characters that straddle two process-output snapshots (replacement characters instead of the completed character).
- Accept universal lifecycle create options (`metadata`, `namespace`, `runtime`, `directory`, `ephemeral`, `volumes`, `sizeClass`, …) in the platform router instead of rejecting them with the size/resources error, and map `cpu` / nested `resources.vcpus` onto `resources.cpus` while still rejecting provider-native resource selectors and non-`vcpus` nested `resources` keys locally.
- Forward `plan`, `pause`, and `lifetime` through `createCompute` instead of silently dropping them.
