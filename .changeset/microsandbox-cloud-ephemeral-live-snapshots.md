---
"@computesdk/microsandbox": patch
---

Allow live disk snapshots on running ephemeral Microsandbox Cloud sandboxes.

- Remove `createOptions: { ephemeral: false }` from `CLOUD_SNAPSHOT_CAPABILITIES` now that Microsandbox Cloud supports live disk snapshots on running ephemeral (`Flat`) sandboxes.
- Capture running cloud sandboxes directly without checking `ephemeral: false` first, keeping the persistent-only guard for stopped sources and the legacy stop/restart fallback.
