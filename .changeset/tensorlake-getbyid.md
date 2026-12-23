---
"@computesdk/tensorlake": patch
---

Verify `getById` and surface list failures. `Sandbox.connect` returns a lazy handle without checking that the sandbox exists, so `getById` now reads status before returning and maps only not-found or terminated sandboxes to null. Transient status and list errors propagate instead of becoming null or an empty list.
