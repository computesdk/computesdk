---
"computesdk": patch
---

Return a clear error from `compute.snapshot.create()` and `compute.snapshot.delete()` when no configured provider supports snapshots, and avoid routing `snapshot.create()` for a tracked instance to a different provider when its owning provider lacks snapshot support.
