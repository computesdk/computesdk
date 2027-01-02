---
description: >-
  Use Beam with ComputeSDK to create sandboxes with token and workspace
  authentication, then run commands with configurable gateway and timeout
  settings.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# Beam

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/beam/" %}

Beam provider for ComputeSDK

## Start with the router

The fastest way to try Beam is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create beam
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Beam. You do not need a local Beam SDK. If you already have the CLI, run `compute new beam` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Beam key.

To call Beam directly from your own code with your own credentials, use the adapter package below.

## Standard sizes

`instances.create({ sizeClass })` maps every standard size to its exact profile through beam-js `cpu` (cores) and `memory` (MiB): `xs` 1/1024, `sm` 1/2048, `md` 2/4096, `lg` 4/8192, `xl` 8/16384, `2xl` 16/32768, `3xl` 32/65536. Beam's default Performance tier takes arbitrary CPU and memory (beam-js accepts 0.1–64 cores). No disk is set.

- Native `cpu` or `memory` with `sizeClass` is a `conflict`.
- `snapshotId` (checkpoint restore) and `sandboxId` are `unsupported`: the restore keeps the checkpoint's resources.
- `cpuTier: 'shared'` caps at 8 vCPU / 16 GiB, so `2xl` and `3xl` are `unsupported` there.
- `pool` placement is `unknown`: Beam lists no CPU/RAM limits for it.
- A GPU box (`gpuClass`, or native `gpu`/`gpuCount`) takes the size's CPU and memory like any other.

With neither `sizeClass` nor `memory`, a sandbox gets 1 GiB of memory.

See [Sandbox sizes](../reference/sizes.md).

## GPUs

`gpuClass` ([Sandbox GPUs](../reference/gpus.md)) sends beam-js `gpu` and `gpuCount`. The models are beam-js's `GpuType` enum:

```typescript
const sandbox = await provider.instances.create({ sizeClass: 'lg', gpuClass: { model: 'h100' } });
// beam-js Sandbox config: { cpu: 4, memory: 8192, gpu: 'H100', gpuCount: 1, ... }
```

| `gpuClass` model | Beam `gpu` |
| --- | --- |
| `t4`, `l4`, `l40s`, `h100` | `T4`, `L4`, `L40S`, `H100` |
| `a10g` | `A10G` (Beam's card is the AWS A10G; Modal's `a10` is a different key) |
| `a100-40`, `a100-80` | `A100-40`, `A100-80` |
| `a6000` | `A6000` |
| `rtx-4090` | `RTX4090` |

- One GPU per box: more are "enabled on request", and Beam VMs take at most one.
- Every box is on-demand: Beam sells no spot GPUs (spot is a CPU tier), so `spot: true` boots on-demand.
- `sizeClass` sets the host CPU and memory; Beam prices them apart from the GPU and lists no per-GPU cap.
- `snapshotId` and `sandboxId` with `gpuClass` are `unsupported`: a checkpoint restore takes no options, so it would boot without the GPU.
- H200, B200 and B300 are on Beam's pricing page but not in beam-js's `GpuType`, so they are not declared yet.
- Native `gpu`/`gpuCount` still pass through untouched; they can't be combined with `gpuClass`.

## VMs and containers

Sandboxes run in containers by default. Pass `useVm: true` to `instances.create` for a VM. A snapshot restores the way it was taken.

## Lifecycle

Snapshots declare rootfs and memory preservation with the source kept; the declared path is `/root`. Restore with `snapshotId`; see [snapshot semantics and cleanup](../reference/compute.md#snapshot-capabilities).

Lifetime: `timeout` sets Beam's keep-warm (`keepWarmSeconds`, rounded up to whole seconds); with none, the adapter sends 300 seconds. There is no `extendLifetime`: Beam's SDK can't read a sandbox's keep-warm or start time back, so it can't move the current deadline later. No total maximum is declared.

## Installation & Setup

```bash
npm install @computesdk/beam
```

Add your Beam credentials to a `.env` file:

```bash
BEAM_TOKEN=your_beam_token
BEAM_WORKSPACE_ID=your_beam_workspace_id
```

## Usage

```typescript
import { beam } from '@computesdk/beam';

const compute = beam({
  token: process.env.BEAM_TOKEN,
  workspaceId: process.env.BEAM_WORKSPACE_ID,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Beam!"');
console.log(result.stdout); // "Hello from Beam!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface BeamConfig {
  /** Beam API token - if not provided, will use BEAM_TOKEN env var */
  token?: string;
  /** Beam workspace ID - if not provided, will use BEAM_WORKSPACE_ID env var */
  workspaceId?: string;
  /** Gateway URL for custom/staging environments */
  gatewayUrl?: string;
  /** Request timeout in milliseconds */
  timeout?: number;
  /** Absolute path of an existing folder commands start in and relative file paths use. Defaults to Beam's /mnt/code; /root is on the sandbox's own disk */
  workdir?: string;
}
```
