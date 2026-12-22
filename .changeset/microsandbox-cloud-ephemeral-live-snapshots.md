---
"@computesdk/microsandbox": patch
---

Improve Microsandbox Cloud snapshots, command execution, pause/resume, deadlines, volumes, and filesystem operations:

- Remove `createOptions: { ephemeral: false }` from `CLOUD_SNAPSHOT_CAPABILITIES` and capture live disk snapshots directly on running ephemeral and persistent cloud sandboxes, treating `scope: 'full'` as a capture hint on cloud (`capabilities.memory` remains `false`).
- Run cloud `runCommand` directly through `execWith` instead of shell-detached polling.
- Support cloud `pause()` / `resume()` (`memory: false`) for persistent (`ephemeral: false`) sandboxes via stop and restart.
- Set `maxDurationSeconds` alongside `idleTimeoutSeconds` when an explicit sandbox `timeout` is provided so instance deadlines are enforced.
- Resolve provider-assigned volume IDs in `volume.get()` and `volume.delete()` so ID-based cleanup destroys the matching volume.
- Skip upfront `exists()` / `stat()` calls in `filesystem.writeFile()` and `filesystem.remove()`, and stream larger writes in 2 MiB chunks.
- Bump `microsandbox` dependency to `^0.8.7`.
