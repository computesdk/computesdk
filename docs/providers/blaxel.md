---
description: >-
  Use Blaxel with ComputeSDK to create sandboxes with API key and workspace
  authentication, and configure image, region, memory, and exposed ports.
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

# Blaxel

Blaxel provider for ComputeSDK

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/blaxel/" %}

## Start with the router

The fastest way to try Blaxel is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create blaxel
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Blaxel. You do not need a local Blaxel SDK. If you already have the CLI, run `compute new blaxel` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Blaxel key.

To call Blaxel directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

`pause()`/`resume()` preserve memory, processes and files. `pause()` asks for a standby and returns once the control plane records one newer than the sandbox's last activity, within 60 s; a sandbox that has just started can ignore the request and goes to standby once idle (about 15 s). `resume()` wakes it with one request.

**Lifetime:** without a `timeout` a sandbox has no ttl and is never deleted by Blaxel (`getInfo().timeout` is `0`). A `timeout` of 5 minutes or more is a ttl counted from creation; a shorter one is an `expires` date. `extendLifetime(ms)` moves either `ms` later (the ttl grows by `ms`, in whole seconds, 5 minutes minimum) and does nothing for a sandbox that never expires. The declared maximum is Tier 0's 7 days; set `lifetimePlan: 'tier-1'` to declare Tier 1's 30 days. `getExpiresAt()` reads the earlier of `expires` and creation plus ttl fresh, `null` when there is no deadline.

Snapshots declare whole-rootfs and memory preservation with the source kept. Restore with `snapshotId`; see [snapshot semantics and cleanup](../reference/compute.md#snapshot-capabilities).

## Standard sizes

`create({ sizeClass })` sets Blaxel's `memory` (MB). Blaxel has no CPU field: the [API reference](https://docs.blaxel.ai/api-reference/compute/create-sandbox) allocates CPU cores = memory / 2048.

| `sizeClass` | Status | Blaxel `memory` | Resolved shape |
| --- | --- | ---: | --- |
| `xs` | `supported` | 2048 MB (1 core / 2048 MiB) | vCPU picks the size: 1024 MB would get 0.5 core, so `xs` takes the first 1-core shape and records the extra RAM. |
| `sm` | supported | 2048 | 1 vCPU / 2048 MiB |
| `md` | supported | 4096 | 2 vCPU / 4096 MiB |
| `lg` | supported | 8192 | 4 vCPU / 8192 MiB |
| `xl`, `2xl`, `3xl` | `unknown` | — | Blaxel's docs disagree on CPU from 16 GB up (API reference: 8 cores at 16 GB; [Sandboxes overview](https://docs.blaxel.ai/Sandboxes/Overview) and troubleshooting: 6 cores), so these are not mapped. |

`sizeClass` overrides the configured `memory` default. It cannot be combined with a native `memory` option (`conflict`), or with `snapshotId` or `sandboxId` (`unsupported`: a fork or an existing sandbox keeps its own memory). `templateId` and `image` still work. The rootfs is an in-memory overlay sized from memory, so no disk is set.

## Installation & Setup

```bash
npm install @computesdk/blaxel
```

Add your Blaxel credentials to a `.env` file:

```bash
BL_API_KEY=your_blaxel_api_key
BL_WORKSPACE=your_blaxel_workspace
```

## Usage

```typescript
import { blaxel } from '@computesdk/blaxel';

const compute = blaxel({
  apiKey: process.env.BL_API_KEY,
  workspace: process.env.BL_WORKSPACE,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Blaxel!"');
console.log(result.stdout); // "Hello from Blaxel!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface BlaxelConfig {
  /** Blaxel API key - if not provided, will use BL_API_KEY env var */
  apiKey?: string;
  /** Blaxel workspace ID - if not provided, will use BL_WORKSPACE env var */
  workspace?: string;
  /** Default image for sandboxes */
  image?: string;
  /** Default region for sandbox deployment */
  region?: string;
  /** Default memory allocation in MB */
  memory?: number;
  /** Default ports to expose on the sandbox */
  ports?: number[];
}
```

### Default Images

The provider automatically selects images based on the runtime specified at creation time:

* **Python:** `blaxel/py-app:latest`
* **Node.js:** `blaxel/ts-app:latest`
* **Default:** `blaxel/base-image:latest`
