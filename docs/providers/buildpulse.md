---
description: >-
  BuildPulse provider for ComputeSDK - private Linux microVMs for AI agents,
  started from the same image as BuildPulse's GitHub Actions runners.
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

# BuildPulse

[BuildPulse](https://buildpulse.io) provider for ComputeSDK - private Linux microVMs for AI agents, started from the same image as BuildPulse's GitHub Actions runners, so an agent runs a repository's tests the way its CI does.

## Installation & Setup

```bash
npm install @computesdk/buildpulse
```

Create an API token with the `sandbox:write` scope in your BuildPulse organization's settings, and add it to a `.env` file:

```bash
BUILDPULSE_API_KEY=bp_your_token
```

## Usage

```typescript
import { buildpulse } from '@computesdk/buildpulse';

const compute = buildpulse({
  apiKey: process.env.BUILDPULSE_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command (it waits for the sandbox to be ready)
const result = await sandbox.runCommand('echo "Hello from BuildPulse!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface BuildPulseConfig {
  /** BuildPulse API token (bp_..., sandbox:write scope) - if not provided, will use BUILDPULSE_API_KEY env var */
  apiKey?: string;
  /** API base URL - if not provided, will use BUILDPULSE_API_URL, then https://platform.buildpulse.io */
  baseUrl?: string;
}
```

## Lifetime

A sandbox is deleted `timeout` after create, 24 hours at most. BuildPulse cannot lengthen it, so `extendLifetime` is not available.

## Sizes

One size, `x64-2x` (2 vCPU / 4096 MiB / 20 GiB disk): `instances.create({ sizeClass: 'md' })` selects it. Other standard tiers are `unsupported`. See [Sandbox sizes](../reference/sizes.md).

## Port URLs

`getUrl({ port })` returns an HTTPS URL that proxies to a port in the sandbox, for HTTP and WebSocket (`protocol: 'wss'`).

```typescript
await sandbox.runCommand('nohup python3 -m http.server 3000 >/tmp/http.log 2>&1 &');
const url = await sandbox.getUrl({ port: 3000 });
```

The default is a signed URL that carries its token as `?bp_preview=`, so it opens as is in a browser or from a program; without the token it answers `401`. `public: true` returns a URL with no token that anyone can open. URLs last 24 hours, and the same sandbox handle returns the same signed URL while at least an hour of it is left. `newToken: true` makes a new signed URL and revokes the port's earlier ones.

## Snapshots

```typescript
const snapshot = await compute.snapshot.create(sandbox.instanceId, { name: 'deps' });
await compute.snapshot.waitUntilReady(snapshot.id);
const fork = await compute.instances.create({ snapshotId: snapshot.id });
```

A snapshot keeps the root disk and memory, so sandboxes started from it resume its running processes; the source pauses about 30 seconds and carries on. `scope: 'disk'` keeps the disk alone: sandboxes boot fresh from it in 1 to 2 seconds and the source pauses about 1 second. One snapshot can start many sandboxes. `create()` waits up to 45 seconds; call `waitUntilReady()` for a snapshot still `creating`. Snapshot storage is free during the beta (10 snapshots, 20 GiB in all, 8 GiB each, kept 30 days).

## Volumes

Volumes are turned on per organization: ask BuildPulse to turn them on for yours.

```typescript
const volume = await compute.volume.create({ name: 'deps-cache' }); // 10 GiB
const sandbox = await compute.instances.create({ volumes: [{ volume, mountPath: '/data' }] });
// ... later, with the sandbox destroyed
await compute.volume.delete(volume.id);
```

A volume is a disk (ext4) that outlives its sandbox: what a sandbox writes under the mount path is there for the next sandbox that mounts the same volume. `volume.create({ name, sizeBytes })` makes one, sized in whole GiB (1 to 20, 10 by default); `volume.get`, `volume.list` and `volume.delete` manage it. Mount up to four when you create a sandbox with `volumes: [{ volume, mountPath }]`, where `volume` is a handle, an id or a name. A volume is mounted read-write (`readOnly` is not supported), on one sandbox at a time, at create only: there is no attach to a running sandbox. It lives in one region, and a sandbox created with a volume handle or id runs there. Right after a sandbox is deleted its volume's data is still being saved for a few seconds; `volume.delete` and a `create()` that mounts the volume wait for that.

## Limitations

- Command output is returned when the command finishes; there is no streaming.
- Beta limits per organization: 10 sandboxes running at once, 30 creates a minute.
