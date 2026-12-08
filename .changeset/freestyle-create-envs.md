---
"@computesdk/freestyle": patch
---

Pass create-time `envs` to the VM. They were dropped, so only variables passed to an individual `runCommand` reached the sandbox; `create({ envs })` now starts the VM with them.
