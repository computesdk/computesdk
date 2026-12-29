---
description: >-
  Set up the Modal provider for ComputeSDK, configure your credentials, and
  create sandboxes to run commands with optional GPU support.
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

# Modal

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/modal/" %}

Modal provider for ComputeSDK - Execute code with GPU support for machine learning workloads.

## Start with the router

The fastest way to try Modal is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create modal
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Modal. You do not need a local Modal SDK. If you already have the CLI, run `compute new modal` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Modal key.

To call Modal directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

Snapshots capture rootfs without memory and leave the source running. Restore with `snapshotId`; running processes do not continue from the captured image.

## Installation & Setup

```bash
npm install @computesdk/modal
```

Add your Modal credentials to a `.env` file:

```bash
MODAL_TOKEN_ID=your_modal_token_id
MODAL_TOKEN_SECRET=your_modal_token_secret
```

## Usage

```typescript
import { modal } from '@computesdk/modal';

const compute = modal({
  tokenId: process.env.MODAL_TOKEN_ID,
  tokenSecret: process.env.MODAL_TOKEN_SECRET,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Modal!"');
console.log(result.stdout); // "Hello from Modal!"

// Clean up
await sandbox.destroy();
```

### Standard sizes

`sizeClass` sets the guest vCPU count and memory for Modal VMs. The CPU
request is 0.125 physical cores, the Modal Sandbox default, and CPU can burst
up to the limit. Modal uses the whole-core limit to size the VM's guest vCPUs.

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'md' });
```

| `sizeClass` | VM guest vCPUs / `cpuLimit` (cores) | `memoryMiB` / `memoryLimitMiB` |
| --- | ---: | ---: |
| `xs` | 1 | 1024 |
| `sm` | 1 | 2048 |
| `md` | 2 | 4096 |
| `lg` | 4 | 8192 |
| `xl` | 8 | 16384 |
| `2xl` | 16 | 32768 |
| `3xl` | 32 | 65536 |

For gVisor, including GPU Sandboxes by default, the CPU request and limit
both use half the tier's vCPU count in physical cores.

Sandbox disk cannot be resized: the VM runtime's root filesystem is a fixed
512 GiB, reported as `resolved.diskMiB: 524288`. Sizes apply to the default
image, `templateId`, and `snapshotId` creates. `sizeClass` cannot be combined
with `cpu`, `cpuLimit`, `memory`, `memoryMiB`, or `memoryLimitMiB`, and a
`experimentalOptions.vm_sidecar_memory_reserve_mib` reserve is `unsupported`
because it boots the main VM below the size.

### GPUs

`gpuClass` ([Sandbox GPUs](../reference/gpus.md)) sends Modal's `gpu` option.
Modal can preempt every GPU Sandbox ("Modal Sandboxes are not subject to
preemption, except in the case where a gpu requirement is specified",
https://modal.com/docs/guide/preemption), so a GPU request needs `spot: true`:

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'md', gpuClass: { model: 'h100', spot: true } });
```

| `gpuClass` model | Modal `gpu` |
| --- | --- |
| `t4`, `l4`, `a10`, `l40s` | `T4`, `L4`, `A10`, `L40S` |
| `a100-40`, `a100-80` | `A100-40GB`, `A100-80GB` |
| `rtx-pro-6000` | `RTX-PRO-6000` |
| `h100` | `H100!` (pinned: a plain `H100` may run on an H200) |
| `h200`, `b200`, `b300` | `H200`, `B200`, `B300` |

Counts are 1, 2, 4 or 8 (A10: up to 4), sent as `H100!:2`. GPU Sandboxes run
under gVisor, and `sizeClass` sets their CPU and memory as above. VM Sandboxes
are CPU-only (https://modal.com/docs/guide/vm-sandboxes), so `gpuClass` with
`runtime: 'vm'` fails before create.

### Configuration Options

```typescript
interface ModalConfig {
  /** Modal token ID - if not provided, will use MODAL_TOKEN_ID env var */
  tokenId?: string;
  /** Modal token secret - if not provided, will use MODAL_TOKEN_SECRET env var */
  tokenSecret?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Modal environment (sandbox or main) */
  environment?: string;
  /** Ports to expose (unencrypted by default) */
  ports?: number[];
  /** Optional-daemond SSE port (defaults to 38989); false disables port exposure, not runtime selection */
  daemonSsePort?: number | false;
  /** Modal app name (default: 'computesdk-modal') */
  appName?: string;
}
```


Ports are exposed with unencrypted tunnels by default for maximum compatibility.

Streaming/processes use native hooks where implemented, otherwise the shell tier.
`processRuntime: 'daemond'` opts into the daemon fallback; `daemonSsePort` alone
does not enable it. See [process tiers](../reference/Instance.md#startprocesscommand-options).
