# Sandbox GPUs

`gpuClass` requests GPUs on the selected provider. It is opt-in: omitting it keeps the provider's native defaults. It is not an alias for a provider's own `gpu` option, and can't be combined with a native `gpu`, `gpuType`, `gpuCount` or `spot`.

A request names a GPU size or exact models, plus how many GPUs per box:

```typescript
create({ gpuClass: { size: 'gpu-24' } });                         // the smallest GPU with at least 24 GB
create({ gpuClass: { model: 'h100', count: 2 } });                // two H100s
create({ gpuClass: { model: ['h100', 'h200'] } });                // an H100, else an H200
create({ sizeClass: 'xl', gpuClass: { size: 'gpu-48' } });       // 8 vCPU / 16 GiB host with a 48 GB GPU
create({ gpuClass: { model: 'h100', spot: true } });              // a spot H100 where the provider offers one
```

| Field | Values | Default |
| --- | --- | --- |
| `size` | `gpu-16`, `gpu-24`, `gpu-32`, `gpu-40`, `gpu-48`, `gpu-80`, `gpu-96`, `gpu-141`, `gpu-180`, `gpu-192`, `gpu-288` (least GPU memory per GPU, GB) | one of `size` or `model` |
| `model` | a model or an ordered list (below) | one of `size` or `model` |
| `count` | `1`, `2`, `4`, `8` | `1` |
| `spot` | `true` asks for a spot box (one the provider can stop to reclaim the GPU) where the provider offers one | `false` |
| `vendor` | with `size`: `nvidia` or `amd` | `nvidia` |

A model covers a size when its GPU memory is at least the size's floor, and a size request gets the smallest covering model the provider declares. There is one size for every GPU memory amount in the table below, so each model is the first pick of the size that matches its memory. Sizes default to NVIDIA cards, since most GPU code is CUDA.

| Model | GPU memory (GB) | Model | GPU memory (GB) |
| --- | ---: | --- | ---: |
| `t4` | 16 | `a100-80` | 80 |
| `l4` | 24 | `h100` | 80 |
| `a10`, `a10g` | 24 | `rtx-pro-6000` | 96 |
| `rtx-4090` | 24 | `h200` | 141 |
| `rtx-5090` | 32 | `b200` | 180 |
| `a100-40` | 40 | `b300` | 288 |
| `l40s`, `a6000` | 48 | `mi300x` (AMD) | 192 |
| | | `mi355x` (AMD) | 288 |

`a10` and `a10g` are separate keys: Modal declares `a10`, Beam declares `a10g` (the AWS A10G). `model: 'a10g'` never matches Modal and `model: 'a10'` never matches Beam; `size: 'gpu-24'` matches both.

## Spot

Without `spot: true`, a request only boots on GPUs the provider declares it won't take back. A provider that doesn't say either way counts as one that might.

With `spot: true`, a model's spot box is used where the provider offers one, and a model with only on-demand boxes boots on-demand. A create picks one offering and doesn't retry another, so where a provider offers both, a spot request gets the spot box and that box's terms: on Daytona it fails at once when no spot GPU is free, and needs Tier 2 or higher. Leave `spot` off to wait for on-demand capacity instead.

## Host CPU and memory

`sizeClass` sets the host CPU/RAM where the provider lets them be set apart from the GPU. Each offering declares its host: `independent` (with optional per-GPU caps), `fixed` (each GPU comes with a set CPU/RAM), or `unknown`. A `sizeClass` the host can't carry fails before create.

## Discovery

```typescript
import { modal } from '@computesdk/modal';

const provider = modal({ tokenId: process.env.MODAL_TOKEN_ID, tokenSecret: process.env.MODAL_TOKEN_SECRET });
console.log(provider.gpus.list());
console.log(provider.gpus.resolve({ size: 'gpu-24', spot: true }));
const sandbox = await provider.instances.create({ gpuClass: { size: 'gpu-24', spot: true } });
console.log(sandbox.gpuPlacement);
// { requested: { size: 'gpu-24', ... }, model: 'l4', count: 1, memoryGB: 24, preemptible: true, provenance: 'adapter-declared' }
```

`provider.gpus.list()` and `resolve(request)` are synchronous, local declarations: they don't check credentials, quota or live capacity. A provider with no GPU declarations resolves `unknown`, and a GPU request to it fails before create. In multi-provider `compute`, a `gpuClass` request pins the selected provider like `sizeClass` and never falls back.

## Providers

| Provider | Models | Per box | Spot | Host |
| --- | --- | --- | --- | --- |
| [Modal](../providers/modal.md#gpus) | T4, L4, A10, L40S, A100 40/80, RTX Pro 6000, H100, H200, B200, B300 | 1–8 (A10: 1–4) | every GPU box (spot only) | independent |
| [Beam](../providers/beam.md#gpus) | T4, L4, A10G, A100 40/80, H100, A6000, RTX 4090, L40S | 1 | on-demand only | independent |
| [Daytona v0](../providers/daytona.md#gpus) | H100, H200, B200, B300, RTX Pro 6000, RTX 4090/5090, L40S, MI355X | 1–8 | on-demand or spot | independent, up to 16 vCPU / 192 GiB per GPU |
| [Prime Intellect](../providers/prime-intellect.md#gpus) | A100 80GB, H100, RTX Pro 6000, H200 | 1–8 (account default: 2 GPUs in total; `gpuLimit` narrows the counts) | on-demand (beta) or spot | independent, up to 48 vCPU in total and 196 GiB per GPU |
