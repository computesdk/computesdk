---
"@computesdk/getrollouts": minor
---

Add snapshots: `snapshot.create` takes a memory and filesystem snapshot of a running sandbox (`POST /sandboxes/{id}/snapshots`, the source keeps running), `snapshot.list` and `snapshot.delete` manage them, and `create({ snapshotId })` boots a new sandbox from one. Previously a create with `snapshotId` threw.
