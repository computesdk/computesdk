---
description: >-
  Install and use the Daytona provider for ComputeSDK to create sandboxes and
  run commands in Daytona development workspaces.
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

# Daytona

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/daytona/" %}

Daytona provider for ComputeSDK - Execute code in Daytona development workspaces.

## Start with the router

The fastest way to try Daytona is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create daytona
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Daytona. You do not need a local Daytona SDK. If you already have the CLI, run `compute new daytona` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Daytona key.

To call Daytona directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

`pause()`/`resume()` perform a stop/start and do not preserve running processes or memory. Snapshots capture the rootfs without memory and keep the source. Restore with `snapshotId`; disk preservation is not process suspension.

**Lifetime:** a sandbox lives 5 minutes unless `timeout` says otherwise. The declared maximum is Starter's 24 hours; set `lifetimePlan: 'team'` to declare Team's 48. A `timeout` or extension is sent as given, never capped; Daytona rejects one above the organization's maximum. `instance.extendLifetime(ms)` moves the current deadline (`lifecyclePolicy.timeoutAt`) `ms` later, rounded up to whole seconds. On `daytona-v0`, a sandbox has no deadline unless created with `timeout`; `extendLifetime` moves an existing TTL's `autoDestroyAt` `ms` later in whole minutes and leaves a sandbox without one alone. `getExpiresAt()` reads `timeoutAt` (`autoDestroyAt` on v0) fresh, `null` when there is no deadline.

## Installation & Setup

```bash
npm install @computesdk/daytona
```

Add your Daytona credentials to a `.env` file:

```bash
DAYTONA_API_KEY=your_daytona_api_key
```

## Usage

```typescript
import { daytona } from '@computesdk/daytona';

const compute = daytona({
  apiKey: process.env.DAYTONA_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Daytona!"');
console.log(result.stdout); // "Hello from Daytona!"

// Clean up
await sandbox.destroy();
```

### Standard sizes

`sizeClass` requests an exact CPU/RAM shape. Daytona takes per-sandbox
`resources` (vCPU, GiB RAM, GiB disk) on image-based creates, so each standard
size boots an image with exactly that shape:

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'md' })
```

| `sizeClass` | `resources` (cpu / memory / disk) |
| --- | --- |
| `xs` | 1 vCPU / 1 GiB / 5 GiB |
| `sm` | 1 vCPU / 2 GiB / 10 GiB |
| `md` | 2 vCPU / 4 GiB / 20 GiB |
| `lg` | 4 vCPU / 8 GiB / 40 GiB |
| `xl` | 8 vCPU / 16 GiB / 80 GiB |
| `2xl` | 16 vCPU / 32 GiB / 160 GiB |
| `3xl` | 32 vCPU / 64 GiB / 320 GiB |

`3xl` needs an organization whose per-sandbox limits (Daytona dashboard → Limits) allow 64 GiB RAM; an org held at 32 GiB gets `memory_max_mib cap 32768` on create.

Without an `image`, a sized create boots `node:22`; set `sizeImage`
in the provider config to change it. `sizeClass` cannot be combined with
`templateId`, `snapshotId` or `snapshot` (a snapshot fixes the resources), or
with native `cpu`, `memory`, `resources`, `disk` or `gpu`.

### GPUs

On `daytona-v0`, `gpuClass` ([Sandbox GPUs](../reference/gpus.md)) sends
`resources.gpu` and `resources.gpuType`, merged with the CPU/RAM of a
`sizeClass`. Types: `H100`, `H200`, `B200`, `B300`, `RTX-PRO-6000`,
`RTX-4090`, `RTX-5090`, `L40S` and `MI355X`, 1, 2, 4 or 8 per box. Each GPU
allows up to 16 vCPU and 192 GiB RAM, so a `sizeClass` above that needs more
GPUs.

```typescript
import { daytonaV0 } from '@computesdk/daytona'

const provider = daytonaV0({ apiKey: process.env.DAYTONA_API_KEY })
const sandbox = await provider.instances.create({ sizeClass: 'xl', gpuClass: { size: 'gpu-48' } })
```

A GPU request boots on-demand unless it sets `spot: true`, which sends
`spot: true`: a spot box "can be terminated at any time without notice when
an on-demand GPU sandbox needs the capacity", fails at once when no spot GPU
is free, and needs Tier 2 or higher. On-demand GPU sandboxes wait for capacity
and count against the organization's GPU quota
(https://www.daytona.io/docs/en/sandboxes, GPU sandboxes).

Like sizes, a GPU needs an image create (`node:22` unless `image` or
`sizeImage` is set). Daytona runs GPU sandboxes on shared regions in its
`earth` region and ignores the target, so a GPU create declares no region:
`regionClass` is dropped as a preference and fails with `regionMode: 'only'`.
v2 (`daytona`) declares no GPUs yet.

### macOS

`os: 'macos'` boots a Mac through Daytona's `createMacos`, from the `base-macos` image (macOS 26 with Xcode and its simulators, Homebrew with git, Node.js and fastlane, and Python; user `lume`, an administrator with passwordless `sudo`). A captured macOS image boots when named as `templateId`.

```typescript
const mac = await compute.sandbox.create({ os: 'macos', sizeClass: 'xl', timeout: 60 * 60_000 });
```

- Macs run on Mac reservations the Daytona organization holds, bought in 24-hour periods or 30-day terms, up to two sandboxes per Mac. Creates use any fitting reservation; with the organization's auto-reserve setting on, a create with no free Mac buys a 24-hour reservation. Pass `reservation` to pin one.
- A Mac create needs a region when the organization can use Macs in several regions. Without `region` or `regionClass`, the adapter names the region of one of the organization's Mac reservations: the one passed as `reservation` (read by its id), else the first active one with room for the size, else the first active one. It reads up to 5 pages of `reservations.list()` (1,000 reservations, since ended ones stay listed) and stops at the first fit. With no active reservation it names none, and Daytona refuses the create when it needs one ("region is required"). So an organization with no reservation needs one, or a `region`, before its first Mac: the adapter never names a region that its auto-reserve could buy a 24-hour Mac in.
- Sizes are Mac cores and memory: `lg` (4 cores, 8 GiB), `xl` (8, 16), `2xl` (16, 32). Below 4 cores and above 18 there is no Mac. No size boots the reserved model's default.
- The lifetime is always sent (Daytona's default deletes a Mac after 300 s) and a Mac is deleted when it ends, freeing its slot.
- No reserved Mac with room (`NO_ACTIVE_RESERVATION`, `NO_FREE_SLOT`, `NO_MAC_AVAILABLE`, `MAC_DISK_FULL`, `AUTO_RESERVE_LIMIT_REACHED`) fails the create with that code, so a router tries the next provider. Macs must be enabled for the organization, or creates fail with `FEATURE_NOT_ENABLED`.
- A registry image or a Linux snapshot can't boot on a Mac.

### Configuration Options

```typescript
interface DaytonaConfig {
  /** Daytona API key - if not provided, will use DAYTONA_API_KEY env var */
  apiKey?: string;
  /** Default runtime environment (e.g. 'node', 'python') */
  runtime?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Image booted for a `sizeClass` create without an `image`; defaults to `node:22` */
  sizeImage?: string;
}
```
