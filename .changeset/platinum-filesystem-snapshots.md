---
"@computesdk/platinum": patch
---

Add a native filesystem, snapshots, volumes, pause/resume and lifetimes to the Platinum provider, on `@platinum-dev/sdk` 0.13.2.

- `timeout` now sets a hard lifetime (`ttl_seconds`): the sandbox is deleted when it expires. Before, `timeout` was ignored and sandboxes had no lifetime. A `timeout` over 24 h is refused; `extendLifetime` keeps a sandbox alive longer.
- File I/O goes through Platinum's files API, with big files written in parts and read in parallel ranges.
- `snapshot` creates, lists and deletes disk-only snapshots, and `snapshotId` creates a sandbox from one.
- `volume` manages volumes that create-time `volumes` mount. A new volume is `block` (each mount its own copy, at disk speed; changes move as commits) unless the create's `type` or the `volumeType` setting says `sharedfs` (one live file system for every mount).
- `pause`/`resume` keep memory.
- With the hosted API, calls about a sandbox go to its own region's API host; with any other `apiUrl`, every call stays on it.
- Create options that are not ComputeSDK's own go to `POST /v1/sandboxes` as given, so any Platinum create field works without an adapter release; ComputeSDK's own options are never sent as they are.
- `template` builds a template from an image, lists templates and deletes them.
