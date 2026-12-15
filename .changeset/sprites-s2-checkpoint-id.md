---
"@computesdk/sprites": patch
---

On S2, snapshots name their checkpoints instead of listing checkpoints afterwards to find the new one. Snapshot creation makes one request fewer, and a checkpoint taken at the same moment can no longer be mistaken for the snapshot's.
