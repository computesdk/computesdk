# @computesdk/digitalocean

DigitalOcean Sandboxes provider for ComputeSDK. Creates hardware-isolated microVMs via [`@digitalocean/dots/sandbox`](https://github.com/digitalocean/dots/tree/feat/sandbox-sdk) and runs commands with the native files API under `/workspace`.

## Installation

```bash
npm install @computesdk/digitalocean
```

This package bundles `@digitalocean/dots/sandbox` (Apache-2.0) until a built release is published on npm. You do not need a separate dots install. The Apache-2.0 license text ships in `THIRD_PARTY_LICENSES/dots-LICENSE`.

## Setup

```bash
export DIGITALOCEAN_ACCESS_TOKEN=dop_v1_...
# Optional: non-default API host (e.g. internal test API)
export DIGITALOCEAN_API_URL=https://api.digitalocean.com
```

## Quick Start

```typescript
import { digitalocean } from '@computesdk/digitalocean';

const compute = digitalocean({
  token: process.env.DIGITALOCEAN_ACCESS_TOKEN,
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('echo "Hello from DigitalOcean!"');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/workspace/hello.txt', 'hi');
console.log(await sandbox.filesystem.readFile('/workspace/hello.txt'));

await sandbox.destroy();
```

## Configuration

```typescript
interface DigitalOceanConfig {
  /** API token — falls back to DIGITALOCEAN_ACCESS_TOKEN */
  token?: string;
  /** API origin — falls back to DIGITALOCEAN_API_URL, then https://api.digitalocean.com */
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

## Features

- Command execution via `sandbox.exec` (shell string or argv)
- Native filesystem under `/workspace` (`files.upload` / `download` / `list` / …)
- Streaming command output (`onStdout` / `onStderr`)
- Preview URLs via `getUrl({ port })` → `sandbox.expose(port)` (HTTPS)
- Snapshots: `compute.snapshot.create` / `waitUntilReady` / restore via `create({ snapshotId })`
- Templates: build a custom template from an OCI image (`sourceOciRef`), then `create({ templateId })`
- Pause / resume with memory kept
- Standard `sizeClass` mapping to DigitalOcean mars size slugs
- List / get / destroy sandboxes

### Preview URLs

Ports are fixed at create time. Pass `ingressPorts` (or ComputeSDK `ports`) when you need a non-default port; otherwise DO publishes `8642, 8080, 9090, 8000, 9000`.

```typescript
const sandbox = await compute.instances.create({ ports: [3000] });
// Service must listen on 0.0.0.0:<port>
const url = await sandbox.getUrl({ port: 3000 });
// Authenticated preview — not anonymous. Prefer a narrowly scoped token for
// these fetches (not your sandbox-management token) in case Authorization is
// visible to untrusted code listening in the guest.
await fetch(url, {
  headers: { Authorization: `Bearer ${process.env.DIGITALOCEAN_PREVIEW_TOKEN}` },
});
```

### Snapshots

```typescript
const source = await compute.instances.create();
await source.filesystem.writeFile('/workspace/marker.txt', 'ok');

const snap = await compute.snapshot.create(source.instanceId, { name: 'before-change' });
await compute.snapshot.waitUntilReady!(snap.id); // create returns while CREATING

const restored = await compute.instances.create({ snapshotId: snap.id });
console.log(await restored.filesystem.readFile('/workspace/marker.txt')); // ok

await restored.destroy();
await source.destroy();
await compute.snapshot.delete(snap.id);
```

### Templates

```typescript
const template = await compute.template.create({
  name: 'my-node-template',
  sourceOciRef: 'registry.digitalocean.com/my-team/my-image:v1',
});
// create() waits until the template build is READY

const sandbox = await compute.instances.create({ templateId: template.id });
```

## Limitations

- **Preview URLs need a Bearer token** — `getUrl` returns HTTPS only; callers must send `Authorization: Bearer <token>`. Prefer a scoped preview token, not the account-wide sandbox-management token. Pausing the sandbox suspends the URL.
- **Filesystem is `/workspace`-rooted** — paths outside `/workspace` are rejected. This provider uses the native files API only.
- **Snapshots are disk/rootfs** (`memory: false`); create is eventual — always `waitUntilReady` before restore.
- Sandboxes bill until destroyed, including while paused.

## Standard sizes

| `sizeClass` | DigitalOcean `size` | Resolved shape |
| --- | --- | --- |
| `xs` | `mars-1vcpu-1gb` | 1 vCPU / 1024 MiB |
| `md` | `mars-2vcpu-4gb` | 2 vCPU / 4096 MiB |
| `lg` | `mars-4vcpu-8gb` | 4 vCPU / 8192 MiB |
| `2xl` | `mars-16vcpu-32gb` | 16 vCPU / 32768 MiB |
| `sm`, `xl`, `3xl` | — | unsupported (no matching enabled slug) |

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'md' });
```

## License

MIT
