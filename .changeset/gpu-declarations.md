---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/modal": patch
"@computesdk/daytona": patch
---

Add standard GPU requests: `gpuClass` takes a GPU size (`gpu-16` to `gpu-180`, the least GPU memory per GPU) or exact models, a count of 1, 2, 4 or 8, and `spot` (off by default). Adapters declare their GPUs with a `gpus` resolver (`provider.gpus.list()` / `resolve()`), and a create records what it booted as `instance.gpuPlacement`. Modal declares its GPU Sandboxes (all preemptible, so spot-only); Daytona v0 declares on-demand and spot GPUs.
