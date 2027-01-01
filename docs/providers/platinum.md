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
  /** How long create waits for the sandbox to reach `running`, in ms (default 60000; 120000 from a snapshot) */
  timeout?: number;
}
```

With the hosted API (`https://api.platinum.dev`), calls about a sandbox go straight to its own region's API host. With any other `apiUrl`, every call goes to that `apiUrl`, so its key is never sent anywhere else. The SDK's `PLATINUM_REGIONAL_ROUTING=0` and `PLATINUM_REGIONAL_CREATES=0` can still turn its regional routing, or its routing of creates, off for the hosted API: calls then go through the default host, which forwards them.

## Templates and sizes

Without `templateId` or `image`, Platinum boots its minimal `pt-base` template, which does not include Node.js. Build a Node template once per organization:

```typescript
const template = await compute.template.create({ name: 'csdk-node22', image: 'node:22-slim', default_ram_mb: 1024 });
```

`template.create` builds from the image and returns once the build is `ready`, or throws with the build log when it fails. It runs nothing at boot (`entrypoint: 'none'`) unless you pass an `entrypoint`; other build fields go to the API as given. `template.list()` includes the global templates such as `pt-base`, and `template.delete(id)` takes a template id.

`sizeClass` maps `sm`, `md`, `lg` and `xl` to Platinum's per-create `cpu` and `ram_mb`, so one template serves every size. `xs` and `2xl` are not declared. CPU and memory caps per sandbox and per organization depend on the organization's tier.

## Platinum create options

Any create option that is not one of ComputeSDK's own goes to `POST /v1/sandboxes` as it is, after the mapped fields, so every Platinum create field works without an adapter release:

```typescript
await compute.sandbox.create({
  templateId: 'csdk-node22',
  cpu: 2, ram_mb: 4096, disk_gb: 20,
  network: { denyOut: ['0.0.0.0/0'] },
  auto_stop_minutes: 30,
});
```

ComputeSDK's own options (`timeout`, `envs`, `name`, `metadata`, `templateId`, `image`, `snapshotId`, `volumes`, `sizeClass`, `runtime`, `namespace`, `directory`, `signal`, other providers' resource names, ...) are mapped or ignored, never sent as they are; ComputeSDK's `runtime` is the language, not Platinum's execution backend. A Platinum option given as well wins over the mapped one, e.g. `ttl_seconds` over `timeout`. A create from a snapshot takes only `ttl_seconds` and `auto_resume` of these and refuses the rest.

## Lifetime

The create option `timeout` (ms) becomes Platinum's hard lifetime, `ttl_seconds`: the sandbox is **deleted** that long after create, in whole seconds rounded up, and at least Platinum's documented minimum of 60 seconds, so never sooner than asked. Platinum's longest lifetime is 24 hours (`compute.sandbox.lifetime.maxMs`); a longer `timeout` is sent as is, for Platinum to judge. Without a `timeout` a sandbox has no fixed lifetime. `getInfo().timeout` reports the lifetime, or `0`.

`instance.extendLifetime(ms)` moves the sandbox's current deadline (`expires_at`) `ms` later, and leaves a sandbox without a lifetime as it is. `getExpiresAt()` returns the current deadline, read fresh (`null` when there is none).

`config.timeout` is different: how long create waits for the sandbox to reach `running`.

## Filesystem

`sandbox.filesystem` uses Platinum's files API. A write is one request, or for a big file the SDK's parts, joined in the sandbox. A file over 16 MiB is read in parallel 16 MiB ranges, and read again if it changes meanwhile. Content round-trips exactly, a leading byte-order mark included.

`runCommand` without a `timeout` gives a command 30 seconds.

## Snapshots

```typescript
const snapshot = await compute.snapshot.create(sandbox.sandboxId);
const copy = await compute.sandbox.create({ snapshotId: snapshot.id, timeout: 600_000 });
await compute.snapshot.delete(snapshot.id);
```

Snapshots are disk-only: they capture the root filesystem, not memory or processes. A restored sandbox boots cold, and `/tmp`, a tmpfs, is not captured (it comes back empty). `snapshot.create` returns once the snapshot can be restored. The source keeps running, and one snapshot restores into any number of sandboxes. A sandbox from a snapshot keeps its source's disk and size, so `snapshotId` takes only `name` and `timeout`, both set before it boots; template, image, envs, metadata, volumes, size and placement options are refused. A sandbox from a snapshot that does not come up is deleted.

`snapshot.list()` walks the organization's live sandboxes; `list({ instanceId })` reads one sandbox's snapshots.

## Volumes

```typescript
const volume = await compute.volume.create({ name: 'data' });
const sandbox = await compute.sandbox.create({ volumes: [{ volume, mountPath: '/mnt/data' }] });
```

`volume` in a mount is what `volume.create()` returned, or a volume id or name; `readOnly: true` mounts it read-only. `volume.delete()` waits while a just-destroyed sandbox releases the volume, and fails at once while a sandbox that still exists holds it.

## Pause and resume

`sandbox.pause()` and `sandbox.resume()` are Platinum's stop and start: memory, processes and disk are kept, and resume continues them. Each returns once the sandbox is `stopped` / `running`. Only a running sandbox can be paused.

## Limitations

- A snapshot is deleted with its sandbox unless the account has durable snapshots enabled. Restoring after the source sandbox is deleted needs durable snapshots. `snapshot.list()` cannot see durable snapshots whose sandbox is deleted; delete those by id.
- A sandbox from a snapshot carries none of the source's volume mounts.
- A pause saves memory unless the host cannot. Then the sandbox keeps only its disk, and `pause()` throws to say so: resume would cold-boot it.
- One `runCommand` call is capped at 85 seconds by Platinum's exec API. Run longer work as a background command.
