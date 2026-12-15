---
"@computesdk/microsandbox": patch
---

Use live disk snapshots on Microsandbox Cloud without stopping running persistent sandboxes.

- Capture running persistent (`ephemeral: false`) cloud sandboxes directly without stop/restart, falling back to stop/restart only if an older cloud server rejects a running source.
- Advertise `fork: true` in cloud snapshot capabilities.
