---
description: >-
  Use Nodus with ComputeSDK to run full Linux microVM sandboxes with Docker,
  snapshots that fork, pause/resume and per-port preview URLs, through an
  E2B-compatible API.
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

# Nodus

Nodus provider for ComputeSDK

[Nodus](https://nodus-compute.ai) runs each sandbox as a full Linux microVM (4 vCPU, 8 GiB, Ubuntu with root, systemd and a running Docker daemon) behind an E2B-compatible API. The adapter wraps the `e2b` npm SDK and sends every call to Nodus's domain, so nothing falls back to `api.e2b.app`.

## Sizes

One standard size: `md` boots the public `base` template (4 vCPU, 8 GiB). Other `sizeClass` values report `unknown` unless you map them to your own templates with `sizeTemplates`. `templateId`, `snapshotId` or `sandboxId` with `sizeClass` is `unsupported`, because a template or snapshot fixes CPU and memory. See [Sandbox sizes](../reference/sizes.md).

## Lifecycle

- **Lifetime:** 300,000 ms by default (`timeout`). The declared maximum is 24 hours from each start (`nodusLifetime` in `@computesdk/nodus/metadata`), as published at [nodus-compute.ai/docs#limits](https://nodus-compute.ai/docs/#limits). A `timeout` is sent as given. `instance.extendLifetime(ms)` moves the sandbox's current end (`getInfo().endAt`) `ms` later.
- **Pause/resume:** keeps memory, running processes and the filesystem.
- **Snapshots:** capture the root filesystem and memory; the source keeps running. `instances.create({ snapshotId })` boots a new, independent sandbox, and one snapshot can boot many (`fork: true`). Snapshots are private to your account. See [snapshot semantics](../reference/compute.md#snapshot-capabilities).
- **Docker:** the default template starts dockerd; `docker run` works with nothing to install.
- **Concurrent commands:** overlapping `runCommand` calls run side by side.
- **Templates:** `template.list()` returns the public `base` template. Custom template builds aren't open yet, and `template.create` throws. Set up a sandbox and snapshot it instead.

## Installation & Setup

```bash
npm install @computesdk/nodus
```

Create an API key in the [Nodus console](https://console.nodus-compute.ai/keys) and add it to a `.env` file:

```bash
NODUS_API_KEY=nd_your_key_from_the_console
```

`E2B_API_KEY` is not read, so the same process can use `@computesdk/e2b` for E2B and this provider for Nodus.

## Usage

```typescript
import { nodus } from '@computesdk/nodus';

const compute = nodus({ apiKey: process.env.NODUS_API_KEY });

const sandbox = await compute.instances.create();
const result = await sandbox.runCommand('python3 -c "print(6 * 7)"');
console.log(result.stdout); // 42

const url = await sandbox.getUrl({ port: 3000 }); // https://3000-<id>-preview.nodus-compute.ai

await sandbox.destroy();
```

### Configuration Options

```typescript
interface NodusConfig {
  /** Nodus API key; falls back to NODUS_API_KEY. */
  apiKey?: string;
  /** Domain, default 'nodus-compute.ai'; falls back to NODUS_DOMAIN. */
  domain?: string;
  /** Template to boot per standard sizeClass (default: md boots the public base template). */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Sandbox lifetime in milliseconds (default 300000). */
  timeout?: number;
}
```
