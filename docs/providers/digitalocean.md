---
description: >-
  DigitalOcean Sandboxes provider for ComputeSDK — hardware-isolated microVMs
  with native command execution and a /workspace files API.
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

# DigitalOcean

[DigitalOcean Sandboxes](https://docs.digitalocean.com/reference/api/reference/sandboxes/) provider for ComputeSDK — create microVMs, run commands, and manage files under `/workspace` via `@digitalocean/dots/sandbox`.

## Installation & Setup

```bash
npm install @computesdk/digitalocean
```

Add your DigitalOcean credentials to a `.env` file:

```bash
DIGITALOCEAN_ACCESS_TOKEN=dop_v1_your_token
# Optional non-default API host
# DIGITALOCEAN_API_URL=https://api.digitalocean.com
```

Create a token with sandbox scopes at [cloud.digitalocean.com/account/api/tokens](https://cloud.digitalocean.com/account/api/tokens).

## Usage

```typescript
import { digitalocean } from '@computesdk/digitalocean';

const compute = digitalocean({
  token: process.env.DIGITALOCEAN_ACCESS_TOKEN,
});

// Create sandbox (defaults: template coding-base, size mars-2vcpu-4gb)
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from DigitalOcean!"');
console.log(result.stdout);

// Work with files under /workspace
await sandbox.filesystem.writeFile('/workspace/hello.py', 'print("hi")');
const content = await sandbox.filesystem.readFile('/workspace/hello.py');

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface DigitalOceanConfig {
  /** DigitalOcean API token — if not provided, uses DIGITALOCEAN_ACCESS_TOKEN */
  token?: string;
  /** API origin — if not provided, uses DIGITALOCEAN_API_URL then the public API */
  apiUrl?: string;
  /** Template name (default: coding-base) */
  template?: string;
  /** Size slug (default: mars-2vcpu-4gb) */
  size?: string;
  /** When false, egress is limited to the platform file-transfer host */
  allowInternetAccess?: boolean;
  /** Guest ports for preview URLs (at most 5); overridable per create via ingressPorts / ports */
  ingressPorts?: number[];
}
```

### Preview URLs

```typescript
const sandbox = await compute.instances.create({ ports: [3000] });
const url = await sandbox.getUrl({ port: 3000 });
// Prefer a narrowly scoped token for preview fetches — not the same token used
// to create/manage sandboxes — in case Authorization is visible to guest code.
await fetch(url, {
  headers: { Authorization: `Bearer ${process.env.DIGITALOCEAN_PREVIEW_TOKEN}` },
});
```

Ports are fixed at create. Omit `ports` / `ingressPorts` for DO defaults (`8642, 8080, 9090, 8000, 9000`). The guest process must listen on `0.0.0.0`. Preview URLs are HTTPS and require a Bearer token (not anonymous).

### Standard sizes

| `sizeClass` | DigitalOcean `size` | Resolved shape |
| --- | --- | --- |
| `xs` | `mars-1vcpu-1gb` | 1 vCPU / 1024 MiB |
| `md` | `mars-2vcpu-4gb` | 2 vCPU / 4096 MiB |
| `lg` | `mars-4vcpu-8gb` | 4 vCPU / 8192 MiB |
| `2xl` | `mars-16vcpu-32gb` | 16 vCPU / 32768 MiB |
| `sm`, `xl`, `3xl` | — | unsupported |

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'md' });
```

## Snapshots

```typescript
const snap = await compute.snapshot.create(sandbox.instanceId, { name: 'checkpoint' });
await compute.snapshot.waitUntilReady!(snap.id);
const copy = await compute.instances.create({ snapshotId: snap.id });
```

Snapshots are disk/rootfs (`memory: false`). Create returns while `CREATING` — call `waitUntilReady` before restore. The source sandbox stays running.

## Templates

```typescript
const template = await compute.template.create({
  name: 'my-template',
  sourceOciRef: 'registry.digitalocean.com/my-team/my-image:v1',
});
const sandbox = await compute.instances.create({ templateId: template.id });
```

## Pause / resume

```typescript
await sandbox.pause();
await sandbox.resume();
```

## Lifetime

No limit: a sandbox runs, and bills, until it is destroyed.

## Limitations

- Filesystem operations are `/workspace`-rooted. Paths outside `/workspace` are rejected.
- Preview URLs from `getUrl` are HTTPS and require `Authorization: Bearer <token>` (not anonymous). Prefer a scoped preview token, not the sandbox-management token. Pausing suspends the URL.
- Sandboxes bill until destroyed, including while paused.
