---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/modal": patch
---

GPU sizes now cover every GPU memory amount in the model table: `gpu-32`, `gpu-40`, `gpu-96`, `gpu-192` and `gpu-288` join the existing sizes, so a size picks the RTX 5090, A100 40 GB, RTX PRO 6000 or B300 instead of skipping to a bigger card. Modal refuses `gpuClass` with `runtime: 'vm'` before create, since VM Sandboxes are CPU-only. A GPU patch no longer reports a conflict for the same nested value written with its keys in another order.
