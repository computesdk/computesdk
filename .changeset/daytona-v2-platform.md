---
"@computesdk/daytona": patch
---

Move the Daytona provider to `@daytona/sdk` 2.4 and the Daytona v2 platform API. Templates map to v2 images, snapshots to v2 memory+disk snapshots, and a registry `image` boots through a v2 registry build. Sandboxes are created `persistent` so pause/resume keeps memory and processes; `ephemeral: true` or mounted volumes create a non-persistent sandbox, which cannot pause. `timeout` sets the v2 sandbox lifetime, command timeouts are enforced in the sandbox, and relative file paths resolve against the working directory.
