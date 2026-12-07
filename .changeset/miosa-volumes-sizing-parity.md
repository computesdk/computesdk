---
'@computesdk/miosa': patch
---

Align `@computesdk/miosa` with MIOSA's OCI image, sizing, volume, and lifecycle APIs:

- Trim and forward `options.image` cleanly on `POST /sandboxes`.
- Support explicit resource sizing (`cpu_count`, `memory_mb`, `disk_size_mb`, `resources.*`, `cpuCount`, `memoryMb`, `diskSizeMb`, `diskMb`, `diskMiB`), per-create `runtimeProfile`/`runtime_profile`, and `persistent` while preserving bare `create()` defaults and verified `Engine.ComputeCatalog` size tiers (`xs` through `xl`).
- Fix `provider.volume` (`create`, `get`, `list`, `delete`) to unwrap MIOSA's `{ data }` envelope and resolve volume names as well as UUIDs.
- Route sandbox volume operations (`attachVolume`, `detachVolume`, `listVolumes`) through `/sandboxes/:id/volumes` using attachment IDs on detach, and support create-time `options.volumes` with cleanup on failure.
- Route Firecracker (`runtime_profile: "standard"`), create-time volumes, OCI images, snapshot restores, templates, persistent sandboxes, explicit `runnerMode: false` creates, and custom resource shapes directly to the account API when `runnerMode` is enabled.
- Declare `snapshot.capabilities.createOptions: { runnerMode: false }` (alongside `source: "kept"`, `fork: true`, `readiness: "immediate"`) and wait out `409 RESOURCE_NOT_RUNNING` during account-API filesystem boot/restore windows.
- Stream large files (>1 MiB) directly over regional runner `POST /fs/upload` and `GET /fs/download` (with `421` misdirect handling and legacy fallback) and support account-API `307` / `421 USE_HOST_TRANSFER_URL` host transfers.
