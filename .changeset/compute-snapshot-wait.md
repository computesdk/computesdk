---
"computesdk": patch
---

Add `compute.snapshot.waitUntilReady(snapshotId, { timeoutMs })`, which waits through the provider that created the snapshot until `create({ snapshotId })` can restore it. It resolves at once on providers whose snapshots are ready when `snapshot.create` returns, and throws when no configured provider has snapshots.
