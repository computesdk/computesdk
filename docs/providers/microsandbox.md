---
description: >-
  Microsandbox provider for ComputeSDK with hardware-isolated local and cloud microVM backends.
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

# Microsandbox

Microsandbox runs hardware-isolated Linux microVMs through one SDK. The ComputeSDK provider supports both the embedded local runtime and microsandbox cloud without changing the sandbox, command, or filesystem API.

Each `microsandbox(...)` provider owns an isolated context, so multiple API keys, cloud profiles, endpoints, and mixed local/cloud providers run concurrently in the same Node.js process.

## Start with the router

The fastest way to try Microsandbox is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create microsandbox
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Microsandbox. You do not need a local Microsandbox SDK. If you already have the CLI, run `compute new microsandbox` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Microsandbox key.

To call Microsandbox directly from your own code with your own credentials, use the adapter package below.

## Installation

Microsandbox requires Node.js 22 or newer.

```bash
npm install computesdk @computesdk/microsandbox
```

## Cloud backend

Cloud is the default backend and does not require virtualization on the caller's machine. Pass an API key directly or let the provider resolve `MSB_API_KEY` (with optional `MSB_API_URL`) or `MSB_PROFILE`:

```typescript
import { compute } from 'computesdk';
import { microsandbox } from '@computesdk/microsandbox';

compute.setConfig({
  provider: microsandbox({
    apiKey: process.env.MSB_API_KEY,
    image: 'python:3.12',
    computeType: 'performance',
  }),
});

const sandbox = await compute.instances.create();
console.log((await sandbox.runCommand('python --version')).stdout);
await sandbox.destroy();
```

You can also select a configured cloud profile with `microsandbox({ profile: 'production' })`. Calling `microsandbox()` with no configuration checks `MSB_API_KEY`, `MSB_PROFILE`, and the active saved cloud profile. If none resolves to cloud, the provider reports how to configure cloud or select local mode instead of silently running locally.

## Local backend

Select local execution explicitly when the sandbox should run on the calling machine. It does not require credentials:

```typescript
compute.setConfig({
  provider: microsandbox({
    backend: 'local',
    image: 'python:3.12',
    ports: [{ host: 8000, guest: 8000 }],
  }),
});
```

You can also pass `home` or `configPath` to isolate local runtime storage and configuration. The local runtime requires supported hardware virtualization: Hypervisor.framework on Apple Silicon macOS, KVM on Linux, or Windows Hypervisor Platform.

## Commands, processes, and files

Both backends support command execution, working directories, environment variables, timeouts, background commands, live stdout/stderr callbacks, named volumes (including `readOnly` mounts), and native filesystem access. On `local`, `startProcess` uses the native process API; on `cloud`, it uses ComputeSDK's shell runtime fallback.

```typescript
await sandbox.filesystem.mkdir('/workspace');
await sandbox.filesystem.writeFile('/workspace/app.js', 'console.log("hello")');

const result = await sandbox.runCommand('node app.js', {
  cwd: '/workspace',
  onStdout: (chunk) => process.stdout.write(chunk),
});
```

## Pause, ports, and snapshots

- **Pause/resume:** Local suspends the VM in memory; cloud pauses persistent (`ephemeral: false`) sandboxes by stopping and restarting the VM with its disk preserved.
- **Published ports:** Local-only via `ports` declared before sandbox creation.
- **Snapshots:**
  - `local`: live full-memory + rootfs snapshots (`memory: true, fork: true`) that keep the source running and fork via copy-on-write memory.
  - `cloud`: live disk-only snapshots (`memory: false, fork: true`) that capture a running ephemeral or persistent sandbox's root disk without stopping it.
- **Volumes:** Supported on both backends with labels, list limits, and read-only mounts. Local supports directory and `kind: 'disk'` volumes; cloud supports directory volumes with GiB-rounded storage quotas.

```typescript
const provider = microsandbox({
  backend: 'local',
  ports: [{ host: 3000, guest: 3000 }],
});

compute.setConfig({ provider });
const sandbox = await compute.instances.create({ ephemeral: false });
console.log(await sandbox.getUrl({ port: 3000 }));

const snapshot = await provider.snapshot.create(sandbox.instanceId, {
  name: 'configured',
});
const restored = await compute.instances.create({ snapshotId: snapshot.id });
```
