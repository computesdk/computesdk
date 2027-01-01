---
"@computesdk/daytona": patch
---

Daytona v0 GPU creates now send `autoDeleteInterval: 0`. Daytona's API refuses GPU sandboxes that aren't ephemeral (400 "GPU sandboxes must be ephemeral; set autoDeleteInterval to 0"), so every `gpuClass` create failed before this. A GPU create with a non-zero `autoDeleteInterval` or `ephemeral: false` is refused with `InstanceGpuError`, and `pause` refuses an ephemeral (GPU) sandbox instead of stopping it, because Daytona deletes an ephemeral sandbox when it stops.
