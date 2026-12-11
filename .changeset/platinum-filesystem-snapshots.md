---
"@computesdk/platinum": minor
---

Add a native filesystem, snapshots, volumes, pause/resume and lifetimes to the Platinum provider, on `@platinum-dev/sdk` 0.13.2. File I/O goes through Platinum's files API, with big files in parallel parts and ranged reads; `snapshot` creates, lists and deletes disk snapshots, and `snapshotId` creates a sandbox from one; `volume` manages volumes that create-time `volumes` mount; `pause`/`resume` keep memory; `timeout` sets a hard lifetime (`ttl_seconds`). Calls about a regional sandbox go to its own region's API host.
