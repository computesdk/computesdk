---
description: >-
  Prime Intellect for ComputeSDK - CPU and GPU sandboxes (A100 80GB, H100, RTX Pro
  6000, H200; on-demand or spot) with commands, files, public ports and live GPU
  availability.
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

# Prime Intellect

[Prime Intellect](https://www.primeintellect.ai) provider for ComputeSDK: CPU and GPU sandboxes (A100 80GB, H100, RTX Pro 6000, H200; on-demand or spot) in microVMs, with command execution, files, public port URLs, pause/resume, lifetime extension and a live GPU availability check.

The adapter calls Prime's Sandboxes REST API (`https://api.primeintellect.ai/api/v1/sandbox`) and each sandbox's gateway directly. It has no runtime dependencies beyond ComputeSDK.

## Installation & Setup

```bash
npm install @computesdk/prime-intellect
```

Create an API key with the **sandbox** scope at [app.primeintellect.ai](https://app.primeintellect.ai/dashboard/tokens). GPU availability and gateway tokens also need `sandbox:read`.

```bash
PRIME_API_KEY=your_prime_api_key
# Optional: create and list sandboxes in a team workspace
PRIME_TEAM_ID=your_team_id
```

## Usage

```typescript
import { primeIntellect } from '@computesdk/prime-intellect';

const provider = primeIntellect({ apiKey: process.env.PRIME_API_KEY });

// CPU sandbox: 2 vCPU / 4 GiB
const sandbox = await provider.instances.create({ sizeClass: 'md', image: 'node:22' });
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);
await sandbox.destroy();

// GPU sandbox: a spot H100 on an 8 vCPU / 16 GiB host
const gpu = await provider.instances.create({ sizeClass: 'xl', gpuClass: { model: 'h100', spot: true } });
console.log((await gpu.runCommand('nvidia-smi')).stdout);
await gpu.destroy();
```

## Configuration

```typescript
interface PrimeIntellectConfig {
  /** API key with the sandbox scope. Falls back to PRIME_API_KEY. */
  apiKey?: string;
  /** Team workspace (team_id). Falls back to PRIME_TEAM_ID; unset uses the personal account. */
  teamId?: string;
  /** Control-plane origin. Falls back to PRIME_API_BASE_URL, then https://api.primeintellect.ai. */
  baseUrl?: string;
  /** Image booted when a create passes no `image` (default `node:22`). */
  image?: string;
  /** Default lifetime in ms (default 60 minutes). */
  timeout?: number;
  /** Root disk in GB (default 32). */
  diskSizeGb?: number;
  /** Outbound internet (default true; Prime itself blocks egress unless told otherwise). */
  internet?: boolean;
  /** The account's cap on active GPUs (Prime's default is 2); limits the declared GPU counts. */
  gpuLimit?: number;
  /** How long create/resume wait for RUNNING, in ms (default 600000). */
  readyTimeoutMs?: number;
  /** Timeout for a foreground command that passes none, in ms (default 300000). */
  commandTimeoutMs?: number;
}
```

Native Prime create fields (`cpu_cores`, `memory_gb`, `disk_size_gb`, `gpu_count`, `gpu_type`, `spot`, `idle_timeout_minutes`, `secrets`, `labels`, `network_allowlist`, `network_denylist`, `start_command`, `restart_policy`, `team_id`, …) can also be passed to `create()` as they are.

## GPUs

| Model | `gpu_type` sent | On-demand / GPU-hr | Spot / GPU-hr |
| --- | --- | ---: | ---: |
| `h200` | `H200_141GB` | $4.88 | $2.44 |
| `h100` | `H100_80GB` | $4.29 | $2.145 |
| `rtx-pro-6000` | `RTX_PRO_6000` | $3.03 | $1.515 |
| `a100-80` | `A100_80GB` | $2.50 | $1.25 |

Prices are Prime's published list prices. CPU ($0.02/vCPU-h), memory and disk are billed on top, and spot discounts only the GPU.

- **Counts:** 1, 2, 4 or 8 GPUs per sandbox. An account can have **2 active GPUs** by default. Pass `gpuLimit` so only the counts your account can boot are declared.
- **On-demand** (the default without `spot: true`) is a Prime beta. Without access, create throws `PrimeIntellectGpuNotEnabledError` (403 `gpu_on_demand_beta_required`). This is an account refusal, not an outage.
- **Spot** (`spot: true`) is open to every account. Prime may preempt a spot sandbox for an on-demand one: every process gets SIGTERM, then SIGKILL after a 5-minute grace period. The sandbox then ends `TERMINATED` with `errorType: "PREEMPTED"`. A command cut off this way throws `PrimeIntellectSandboxNotRunningError` with `preempted: true`, and `getInfo().metadata.preempted` is `true`.
- **Host:** `sizeClass` sets `cpu_cores` and `memory_gb` apart from the GPU (up to 48 vCPU, 196 GiB per GPU).
- **No capacity:** create throws `PrimeIntellectCapacityError`, whose message reads "has no GPU capacity available". This happens when Prime can't place the sandbox (`PLACEMENT_FAILED`), answers 503 at capacity, or a GPU create is still `PENDING` at `readyTimeoutMs`.
- GPU sandboxes can't be paused.

Check live capacity before creating (a snapshot, not a reservation):

```typescript
import { primeIntellectGpuAvailability } from '@computesdk/prime-intellect';

await primeIntellectGpuAvailability({ apiKey: process.env.PRIME_API_KEY }, { model: 'h100', count: 1, spot: true });
// [{ gpuType: 'H100_80GB', model: 'h100', available: true, sxm: true }]
```

## Features and limits

- **Commands** run through the gateway's ConnectRPC `CommandSession/Start` stream, under `bash` when the image has it and `sh` otherwise. `cwd`, `env`, `timeout` and `background` are supported. A command killed at its `timeout` returns exit code 124 with `timedOut: true`.
- **Files:** `readFile`/`writeFile` use the gateway's `/download` and `/upload` (uploads create parent directories). `mkdir`, `readdir`, `exists` and `remove` run shell commands.
- **Ports:** `getUrl({ port })` publishes the port at `https://<port>-<sandbox-id>.sandbox-v2-prod.pinfra.io` through a private network the adapter keeps for the sandbox (`computesdk-<id>`). It adds an `internet -> tag:computesdk-public` rule. The URL is **public and unauthenticated** and serves HTTP only. Your server must listen on `0.0.0.0`. Ports 2222 and 49983 are reserved. `destroy` deletes the network.
- **Lifetime:** `timeout` becomes `timeout_minutes` (default 60, rounded up). Prime has no maximum. `extendLifetime(ms)` moves the deadline later with `PUT /timeout`.
- **Pause/resume** keeps memory and running processes, except on GPU sandboxes and sandboxes with volumes.
- **Images:** any public OCI image. The first use of an image builds its VM artifact, so that sandbox stays `PENDING` longer.
- **Egress:** Prime blocks outbound traffic by default. The adapter opens it (`network_denylist: []`) unless you pass `internet: false` or your own allow/deny list.
- There are no templates or snapshots through ComputeSDK yet. Prime checkpoints are not wired.

## Testing

```bash
pnpm --filter @computesdk/prime-intellect test                   # mock-only
PRIME_API_KEY=... pnpm --filter @computesdk/prime-intellect test  # + live conformance suite (CPU)
RUN_GPU_LIVE=1 PRIME_API_KEY=... pnpm --filter @computesdk/prime-intellect test  # + one spot A100 boot (costs GPU minutes)
```
