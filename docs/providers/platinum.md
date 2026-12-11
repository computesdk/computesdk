---
description: >-
  Platinum provider for ComputeSDK - microVM sandboxes with CPU and memory chosen
  per create, a native filesystem, disk snapshots, volumes and preview URLs.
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

# Platinum

[Platinum](https://www.platinum.dev) provider for ComputeSDK - microVM sandboxes with CPU and memory chosen per create, a native filesystem, disk snapshots, volumes and preview URLs.

## Installation & Setup

```bash
npm install @computesdk/platinum
```

Add your Platinum API key to a `.env` file:

```bash
PLATINUM_API_KEY=your_platinum_api_key
```

Create a key in the [Platinum dashboard](https://platinum.dev/dashboard#apikeys). `PT_TOKEN` is accepted as a fallback.

## Usage

```typescript
import { platinum } from '@computesdk/platinum';

const compute = platinum({
  apiKey: process.env.PLATINUM_API_KEY,
});

// Create sandbox from a template, at a standard size
const sandbox = await compute.instances.create({ templateId: 'csdk-node22', sizeClass: 'md' });

// Run a command
const result = await sandbox.runCommand('echo "Hello from Platinum!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface PlatinumConfig {
  /** Platinum API key - if not provided, will use PLATINUM_API_KEY, then PT_TOKEN */
  apiKey?: string;
  /** API base URL - defaults to PLATINUM_API_URL / PT_API_URL, then https://api.platinum.dev */
  apiUrl?: string;
  /** Template to boot when a create names neither `templateId` nor `image` */
  template?: string;
  /** How long create waits for the sandbox to reach `running`, in ms (default 60000) */
  timeout?: number;
}
```

## Templates and sizes

Without `templateId` or `image`, Platinum boots its minimal `pt-base` template, which does not include Node.js. Build a Node template once per organization:

```bash
pt template build csdk-node22 --image node:22-slim --entrypoint none --cpu 1 --ram 1024 --wait
```

`sizeClass` maps `sm`, `md`, `lg` and `xl` to Platinum's per-create `cpu` and `ram_mb`, so one template serves every size. `xs` and `2xl` are not declared. CPU and memory caps per sandbox and per organization depend on the organization's tier.

## Lifetime

The create option `timeout` (ms) becomes Platinum's hard lifetime, `ttl_seconds`: the sandbox is deleted that long after create, plus a quarter (at most 2 hours) of slack, and at least 60 seconds. A timeout whose lifetime would pass 24 hours, Platinum's longest, sets none. Without a `timeout` a sandbox has no fixed lifetime. `getInfo().timeout` reports the lifetime, or `0`.

`config.timeout` is different: how long create waits for the sandbox to reach `running`.

## Filesystem

`sandbox.filesystem` uses Platinum's files API. A small file is one request. A file over 32 MiB is written in 16 MiB parts, 8 at a time, joined in the sandbox by one command, and a file over 16 MiB is read in parallel 16 MiB ranges.

## Snapshots

```typescript
const snapshot = await compute.snapshot.create(sandbox.sandboxId);
const copy = await compute.sandbox.create({ snapshotId: snapshot.id, timeout: 600_000 });
await compute.snapshot.delete(snapshot.id);
```

Snapshots capture the root filesystem, not memory: a restored sandbox boots cold, and `/tmp` (tmpfs) comes back empty. The source keeps running, and one snapshot restores into any number of sandboxes. A sandbox from a snapshot keeps its source's disk and size, so `snapshotId` takes only `name` and `timeout`; template, image, envs, metadata, volumes, size and placement options are refused.

`snapshot.list()` walks the organization's live sandboxes; `list({ instanceId })` reads one sandbox's snapshots.

## Volumes

```typescript
const volume = await compute.volume.create({ name: 'data' });
const sandbox = await compute.sandbox.create({ volumes: [{ volume, mountPath: '/mnt/data' }] });
```

`volume` in a mount is what `volume.create()` returned, or a volume id or name; `readOnly: true` mounts it read-only. `volume.delete()` waits while a just-destroyed sandbox still holds the volume.

## Pause and resume

`sandbox.pause()` and `sandbox.resume()` are Platinum's stop and start: memory, processes and disk are kept, and resume continues them. Each returns once the sandbox is `stopped` / `running`.

## Limitations

- A snapshot is deleted with its sandbox unless durable snapshots are on for the organization, so restoring after the source is destroyed needs them. `snapshot.list()` cannot see durable snapshots whose sandbox is deleted; delete those by id.
- A sandbox from a snapshot carries none of the source's volume mounts.
- A pause saves memory unless the host cannot; then the sandbox keeps only its disk and cold-boots on resume.
- One `runCommand` call is capped at 85 seconds by Platinum's exec API. Run longer work as a background command.
