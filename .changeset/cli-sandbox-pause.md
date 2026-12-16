---
"@computesdk/cli": patch
"computesdk": patch
---

Add sandbox pause and resume to the CLI. `compute instances pause [id]` and `compute instances resume [id]` pause a running instance (no compute billed, timeout stopped) and bring it back. `--pause files|memory` on `new`, `create`, `run` and `route` places only on providers that can pause, and `compute {instances,actions} settings set --pause files|memory|none` sets the org's routing rule, which `settings` shows. `get` and `list` show a paused instance, `list --status paused` filters to them, and `extend --for` counts running time, so paused time no longer shortens an extension. `SandboxSummary` gains the optional `pausedAt`, `pausedMs` and `pausedStorageUsd` fields.
