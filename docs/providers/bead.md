---
description: >-
  bead provider for ComputeSDK - E2B-compatible Firecracker microVMs with
  standard sizes, filesystem access, pause/resume and per-port preview URLs.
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

# bead

bead provider for ComputeSDK: E2B-compatible Firecracker microVMs with standard sizes, filesystem access, pause/resume and per-port preview URLs.

[bead](https://bead.run) serves E2B's API. This provider wraps the `e2b` npm SDK and points it at bead: control calls go to `https://api.bead.run`, and commands and files go to each machine's own domain from the create or connect answer, so no call falls back to `api.e2b.app`.

bead runs in the EU (Falkenstein, Germany). A US region is planned.

## Installation

```bash
npm install @computesdk/bead
```

## Setup

1. Install the bead CLI and create an organization key: `curl -fsSL https://dl.bead.run/install.sh | sh`, then `bead enroll`. It writes the key to `~/.config/bead/org.key` and prints the organization ID.
2. Set the environment variable:

```bash
export BEAD_API_KEY="$(cat ~/.config/bead/org.key)"
```

`E2B_API_KEY` is not read, so the same process can use `@computesdk/e2b` for E2B and this provider for bead, and an E2B key is never sent to bead.

## Quick Start

```typescript
import { compute } from 'computesdk';
import { bead } from '@computesdk/bead';

compute.setConfig({
  provider: bead({ apiKey: process.env.BEAD_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.destroy();
```

## Configuration

```typescript
interface BeadConfig {
  /** bead organization API key. Falls back to BEAD_API_KEY. */
  apiKey?: string;
  /** Deployment domain, default 'bead.run' (the API is https://api.<domain>). */
  domain?: string;
  /** Machine lifetime in milliseconds (default 300000) */
  timeout?: number;
}
```

## Features

- **Command execution**: exit codes, env and cwd per command; a non-zero exit is returned, not thrown; `background: true` starts a command and returns at once
- **Filesystem**: read, write, list, mkdir, exists, remove
- **Pause/resume**: pause keeps memory and the filesystem; `resume()` reconnects
- **Preview URLs**: `getUrl({ port })` returns the port's preview URL (below)
- **Standard sizes**: `sizeClass` picks a bead machine size

### Preview URLs

bead has no unauthenticated public URLs. `getUrl({ port })` asks the API for the port's preview URL, `https://<port>-<instanceId>.<domain>/?bead_preview=<token>`. The URL carries the port's capability, so a client can call it without the `e2b-traffic-access-token` header; treat it as a secret. The server must listen on `127.0.0.1` or `0.0.0.0`.

## Standard sizes

Without `sizeClass` a machine gets bead's default size, `small` (2 vCPU / 4 GiB).

| `sizeClass` | bead size | vCPU | Memory | Disk |
| --- | --- | ---: | ---: | ---: |
| `xs`, `sm` | `xs` | 1 | 2 GiB | 20 GiB |
| `md` | `small` | 2 | 4 GiB | 40 GiB |
| `lg` | `medium` | 4 | 8 GiB | 40 GiB |
| `xl` | `large` | 8 | 16 GiB | 80 GiB |
| `2xl` | `xlarge` | 16 | 32 GiB | 160 GiB |

`3xl` is `unsupported`. The size is sent as E2B's `cpuCount`, so `sizeClass` cannot be combined with a native `cpuCount` or `memoryMB` (`conflict`), and a snapshot keeps the size it was taken at (`templateId`/`snapshotId` with `sizeClass` is `unsupported`).

## Limitations

- Snapshots and templates are not exposed through this provider.
- Streaming output, stdin and process handles are not implemented; `runCommand` returns when the command exits.
