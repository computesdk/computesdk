---
"@computesdk/beam": minor
---

Beam now declares GPUs: `beam().gpus` and `beamMetadata().gpus` list the beam-js `GpuType` models (`t4`, `l4`, `a10g`, `a100-40`, `a100-80`, `h100`, `a6000`, `rtx-4090`, `l40s`), one on-demand GPU per box on an independent host, and a standard `gpuClass` create sends beam-js `gpu` and `gpuCount`. `sizeClass` composes with `gpuClass` (and with a native `gpu`/`gpuCount`, which no longer answers `unknown`), so `{ sizeClass: 'lg', gpuClass: { model: 'h100' } }` boots 4 vCPU / 8 GiB with one H100. A `gpuClass` create with `snapshotId` or `sandboxId` is refused, because a checkpoint restore takes no options and would boot without the GPU. Native `gpu`/`gpuCount` creates still pass through untouched.
