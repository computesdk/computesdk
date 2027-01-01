---
description: >-
  floo provider for ComputeSDK - Firecracker micro-VM sandboxes with filesystem
  access, persistent processes, pause/resume, memory snapshots, volumes and
  per-port tunnel URLs.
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

# floo

[floo](https://getfloo.com) provider for ComputeSDK - Firecracker micro-VM sandboxes with filesystem access, persistent processes, pause/resume, memory snapshots, volumes and per-port tunnel URLs.

The adapter wraps [`floo-sandbox`](https://www.npmjs.com/package/floo-sandbox), floo's Node client, which follows Modal's JavaScript SDK names.

## Installation

```bash
npm install @computesdk/floo
```

Requires Node 22.19 or later.

## Setup

1. Create an API key with **Get API key** in the [floo dashboard](https://app.getfloo.com) sidebar.
2. Set the environment variable:

```bash
export FLOO_API_KEY=your_api_key_here
```

## Quick Start

```typescript
import { compute } from 'computesdk';
import { floo } from '@computesdk/floo';

compute.setConfig({
  provider: floo({ apiKey: process.env.FLOO_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -e "console.log(6 * 7)"');
console.log(result.stdout); // 42

await sandbox.destroy();
```

## Configuration

| Option | Environment variable | Default |
| --- | --- | --- |
| `apiKey` | `FLOO_API_KEY` | required |
| `apiUrl` | `FLOO_API_URL` | `https://api.getfloo.com` |
| `orgId` | `FLOO_ORG_ID` | the key's own org |
| `appName` | `FLOO_APP_NAME` | `computesdk-<digest of org or key>` |
| `timeout` | | 15 minutes |
| `persistent` | | `true` |

Sandboxes run under a floo app, created on first use. App names are unique across floo, so the default name carries a short digest of the org or key.

## Sizes

floo's sizes are fixed; a request runs on the smallest that holds it:

| Size | vCPU | Memory | Disk |
| --- | --- | --- | --- |
| small | 1 | 512 MiB | 4 GiB |
| medium | 2 | 2 GiB | 8 GiB |
| large | 4 | 4 GiB | 16 GiB |
| xlarge | 8 | 16 GiB | 32 GiB |

Pass `cpu` and `memoryMiB` on create. Of ComputeSDK's standard size classes, `xl` maps to xlarge; the others have no floo size that meets their RAM floor.

## Behaviour

- **Persistent by default.** A persistent sandbox keeps what runs in it between commands, can pause and resume, and lives 24 hours: floo-sandbox gives it a day whatever `timeout` says, so a persistent sandbox does not end at a create `timeout`. Pass `persistent: false` in config for sandboxes that start a machine only while a command runs.
- **Lifetime:** at most 24 hours on Pro, Team and Enterprise, and one hour on Starter. On Starter, pass `persistent: false` and a `timeout` of an hour or less. There is no API to extend a running sandbox.
- **Pause and resume:** `sandbox.pause()` / `sandbox.resume()` keep files, memory and running processes. Only a persistent sandbox can pause.
- **Snapshots** are memory snapshots: the source keeps running, and `create({ snapshotId })` restores one, processes included, on this or any other machine. Create the source with `experimentalEnableSnapshot: true`; such a sandbox is not persistent. A snapshot expires by itself.
- **Images:** `image` or `templateId` takes a registry reference (built and cached on first use) or a floo image id. The default is `node:22`, which every floo host has built, so a default create builds nothing. For Docker, use `preset: 'docker'` (below).
- **Volumes** mount at create through ComputeSDK's unified `volumes` option.
- **Presets:** `create({ preset: 'docker' })` starts a sandbox with a Docker daemon available. A preset takes no `ports`, `volumes`, `secrets` or `command`, and create throws when given one.
- **URLs:** `getUrl({ port })` returns the tunnel for a port passed in `ports` on create.
- **Listing:** `list()` returns the provider's own sandboxes, those of its floo app that have not finished, newest first.
