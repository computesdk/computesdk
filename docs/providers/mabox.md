---
description: >-
  Mabox provider for ComputeSDK - Firecracker microVM sandboxes with Golden
  Snapshots, pause/resume, live disk snapshots, and persistent volumes.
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

# Mabox

[Mabox](https://github.com/openma-ai/mabox) provider for ComputeSDK. Runs hardware-isolated Firecracker microVM sandboxes with Golden Snapshot restore, memory-preserving pause/resume, live disk snapshots, persistent block volumes, and a zero-DB Edge Data Plane.

## Installation & Setup

```bash
npm install @computesdk/mabox
```

Configure your API key and endpoint in `.env`:

```bash
MABOX_API_KEY=your_mabox_api_token
MABOX_API_URL=https://api.mabox.dev
```

## Usage

```typescript
import { mabox } from '@computesdk/mabox';

const compute = mabox({
  apiKey: process.env.MABOX_API_KEY,
  apiUrl: process.env.MABOX_API_URL,
});

// Create sandbox
const sandbox = await compute.instances.create({ sizeClass: 'md' });

// Run a command
const result = await sandbox.runCommand('echo "Hello from Mabox!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

## Capabilities

- **Sizes**: Supports all standard size classes (`xs`–`3xl`, up to 32 vCPUs and 64 GiB RAM) as well as native `cpus`, `memoryMb`, and `diskGb` options.
- **Pause & resume**: Memory-preserving Firecracker VM checkpoints (`pause()` / `resume()`).
- **Snapshots**: Zero-freeze live disk snapshots (`compute.snapshot.create()`) with instant fork/restore via `compute.instances.create({ snapshotId })`.
- **Persistent volumes**: Block volumes (`compute.volume.*`) mountable at sandbox creation time via `volumes`.
- **Preview URLs**: Supports wildcard preview domains (`MABOX_PREVIEW_DOMAIN`) or path-based Edge proxying (`/_mabox/proxy/<sandbox>/<port>`).
