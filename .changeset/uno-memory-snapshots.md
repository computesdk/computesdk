---
"@computesdk/uno": patch
---

`snapshot.create(id, { scope: 'full' })` keeps the machine's memory as well as its disk where the account has memory snapshots: `create({ snapshotId })` then continues from the snapshot instead of booting. Such a snapshot expires (`metadata.expiresAt`, 24 hours by default). Without `scope: 'full'`, and wherever the API refuses, the disk is copied as before.
