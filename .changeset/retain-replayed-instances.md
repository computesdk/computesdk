---
'computesdk': patch
---

Keep attached instances when creation is cancelled. Providers can return `cleanupOnFailure: false` to preserve an existing instance on cancellation or egress setup failure. Stop retrying cancelled volume mounts and clean up new allocations when cancellation races delivery.
