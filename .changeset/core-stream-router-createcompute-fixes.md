---
"computesdk": patch
"@computesdk/provider": patch
---

- Fix `emitProcessDiff` corrupting multi-byte UTF-8 characters that straddle two process-output snapshots (replacement characters instead of the completed character).
- Accept universal create options (`metadata`, `namespace`, `runtime`, `directory`, `ephemeral`, `sizeClass`, …) in the platform router instead of rejecting them with the size/resources error, and map `cpu` / nested `resources.vcpus` onto `resources.cpus`.
- Forward `plan`, `pause`, and `lifetime` through `createCompute` instead of silently dropping them.
- Route multi-provider `destroy` only to the provider that owns the instance, so a failed owner destroy cannot be masked by another provider false-succeeding while the instance keeps billing.
