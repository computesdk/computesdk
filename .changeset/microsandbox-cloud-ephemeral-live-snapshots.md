---
"@computesdk/microsandbox": patch
---

Allow live disk snapshots on running ephemeral Microsandbox Cloud sandboxes and treat `scope: 'full'` as a capture hint on cloud.

- Remove `createOptions: { ephemeral: false }` from `CLOUD_SNAPSHOT_CAPABILITIES` now that Microsandbox Cloud supports live disk snapshots on running ephemeral (`Flat`) sandboxes.
- Capture running cloud sandboxes directly without checking `ephemeral: false` first, keeping the persistent-only guard for stopped sources and the legacy stop/restart fallback.
- Treat `scope: 'full'` as a capture hint on Microsandbox Cloud by capturing a live disk snapshot instead of throwing (matching other `memory: false` ComputeSDK providers while `capabilities.memory` remains `false`).
