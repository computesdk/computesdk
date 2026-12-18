---
description: >-
  Cubicle provider for ComputeSDK — fast QEMU/KVM microVM sandboxes with native
  streaming, filesystem operations, memory-preserving pause/resume, and
  decoupled snapshots.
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

# Cubicle

[Cubicle](https://cubicle.sh) provider for ComputeSDK — fast QEMU/KVM microVM sandboxes with native command streaming, filesystem operations, memory-preserving pause/resume, and decoupled snapshots.

## Installation & Setup

```bash
npm install @computesdk/cubicle
```

Create a Cubicle API key at [app.cubicle.sh](https://app.cubicle.sh) and add it to `.env`:

```bash
CUBICLE_API_KEY=cbk_...
```

## Usage

```typescript
import { cubicle } from '@computesdk/cubicle';

const compute = cubicle({
  apiKey: process.env.CUBICLE_API_KEY,
});

// Create sandbox (defaults to `small`: 2 vCPU / 4 GiB RAM / 40 GiB disk)
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Cubicle!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface CubicleConfig {
  /** Cubicle API key (`cbk_...`). Falls back to `CUBICLE_API_KEY`. */
  apiKey?: string;
  /** Cubicle API base URL. Falls back to `CUBICLE_API_URL`, then `https://api.cubicle.sh`. */
  apiUrl?: string;
  /** Default organization slug or UUID when an account spans multiple orgs. */
  org?: string;
  /** Default Box size when `sizeClass` and `size` are omitted (default: `'small'`). */
  size?: 'small' | 'default' | 'large' | 'xlarge';
  /** Default base image when `baseImage` is omitted (default: `'debian-desktop'`). */
  baseImage?: 'debian-desktop' | 'debian-cloud' | 'omarchy-desktop' | 'ubuntu-ci';
  /** Default idle auto-pause timeout in seconds (`null` disables idle pause). */
  pauseOnIdleSeconds?: number | null;
}
```

## Standard Sizes (`sizeClass`)

| `sizeClass` | Cubicle `size` | vCPU | RAM | Disk |
| --- | --- | ---: | ---: | ---: |
| `md` | `small` | 2 | 4 GiB | 40 GiB |
| `lg` | `default` | 4 | 8 GiB | 40 GiB |
| `xl` | `large` | 8 | 16 GiB | 80 GiB |
| `2xl` | `xlarge` | 16 | 32 GiB | 160 GiB |

Cubicle's smallest size is `small` (2 vCPU / 4 GiB), so `xs`, `sm`, and `3xl` report `unsupported`.

## Lifecycle & Capabilities

- **Pause / Resume:** `pause()` and `resume()` preserve running processes and memory (`pauseCapabilities: { memory: true }`).
- **Snapshots:** `compute.snapshot.create()` captures rootfs and memory while keeping the source Box running, and saved snapshots survive source Box deletion. Restore into a new Box with `compute.instances.create({ snapshotId })`.
- **Lifetime & Command Limits:** Paid Boxes have no fixed maximum runtime (`unbounded: true`). Foreground commands default to 60 s and support timeouts up to 7 days.
- **Previews (`getUrl`):** Cubicle previews are auth-protected by default. `getUrl({ port })` returns Cubicle's one-click `browserUrl` (and rotates the token when `newToken: true` is passed). For programmatic non-browser access, call `box.previews.create(port)` via `sandbox.getInstance()` to obtain the `X-Cubicle-Preview-Token` header.
