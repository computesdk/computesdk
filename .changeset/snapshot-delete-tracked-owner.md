---
"computesdk": patch
---

`compute.snapshot.delete` only deletes a snapshot through the provider that created it when that provider is known, so a missing snapshot is no longer deleted by name on another provider.
