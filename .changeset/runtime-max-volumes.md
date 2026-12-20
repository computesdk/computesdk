---
'@computesdk/runtime': minor
---

Runtime Cloud: `cpu: 'max'` asks for Runtime's fastest vCPUs, from the config or per create. `memoryMiB` and `diskMiB` now convert to Runtime's GB (10^9 bytes): 16384 MiB was sent as 16 GB, 7% less memory than asked. Volumes: `compute.volume` creates, finds, lists and deletes Runtime volumes, and `volumes: [{ volume, mountPath }]` mounts one at create. Runtime's own create fields (`user`, `idlePauseSeconds`, `autoWake`, ...) can be given per call; other providers' options are never sent. `envs` become the sandbox's own environment, kept by every handle to it. A snapshot is one call, and the provider declares what a snapshot keeps. `withruntime` begins loading when the provider is imported, so the first create does not wait for it.
