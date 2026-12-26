---
"@computesdk/kedge": patch
---

`timeout` now sets a fixed lifetime from creation, with no maximum. Using a sandbox no longer extends it. `hardDeadline` is gone because every lifetime is now fixed, and `memory_mb` is gone in favor of `memoryMb`. `cpuBurst: false` is no longer ignored, and restores reject `cpuBurst` because they keep the source's setting. Kedge rejects a `scratchMode` it can't provide, so `create` no longer checks the mode in the response. Errors for HTTP 429 now carry Kedge's own message. In TypeScript, `KedgeSandbox.expiresAt` is now optional.
