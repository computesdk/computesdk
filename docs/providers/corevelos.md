---
description: >-
  Corevelos provider for ComputeSDK - hardware-isolated Linux MicroVM sandboxes
  with streaming commands, native binary-safe files, signed or public preview
  URLs, memory-preserving pause/resume, snapshots, templates, and volumes.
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

# Corevelos

[Corevelos](https://corevelos.com) provider for ComputeSDK — hardware-isolated Linux MicroVM sandboxes with live CPU/RAM hotplug, streaming commands, native files, preview URLs, memory-preserving pause/resume, snapshots, templates, and persistent volumes. Works with both **Corevelos Cloud** (`https://api.corevelos.com`) and self-hosted **Corevelos Open Source** deployments.

## Installation & Setup

```bash
npm install @computesdk/corevelos
```

Create an API key (`cv_...`) in the Corevelos Console ([corevelos.com](https://corevelos.com)) and add it to your `.env` file:

```bash
COREVELOS_API_KEY=cv_your_api_key
# Optional: point at a self-hosted Corevelos Control Plane
# COREVELOS_API_URL=https://api.corevelos.com
```

## Usage

```typescript
import { corevelos } from '@computesdk/corevelos';

const compute = corevelos({
  apiKey: process.env.COREVELOS_API_KEY,
});

// Create a sandbox
const sandbox = await compute.instances.create({
  sizeClass: 'sm',
  timeout: 10 * 60_000,
});

// Run a command
const result = await sandbox.runCommand('echo "Hello from Corevelos!"');
console.log(result.stdout);

// Stream live output
await sandbox.runCommand('for i in 1 2 3; do echo tick $i; sleep 1; done', {
  onStdout: (chunk) => process.stdout.write(chunk),
});

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hello from corevelos');
const text = await sandbox.filesystem.readFile('/tmp/hello.txt');
console.log(text);

// Get a preview URL for a port
const url = await sandbox.getUrl({ port: 3000 });
console.log(url);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface CorevelosConfig {
  /** Corevelos API key (`cv_...`). Falls back to `COREVELOS_API_KEY`. */
  apiKey?: string;
  /** Control-plane base URL. Falls back to `COREVELOS_API_URL`, then `https://api.corevelos.com`. */
  apiBaseUrl?: string;
  /** Default template ID or alias (defaults to the deployment default, e.g. `corevelos-base`). */
  template?: string;
  /** Default sandbox lifetime in milliseconds (default: 600000). */
  timeout?: number;
  /** Default port exposure: `'restricted'` (default, signed per-port URLs) or `'public'`. */
  exposure?: 'public' | 'restricted';
  /** Pause instead of deleting when timeout expires. */
  autoPause?: boolean;
  /** Wake a paused sandbox on inbound traffic (requires `autoPause: true`). */
  autoResume?: boolean;
  /** Project ID when using a multi-project session token. */
  projectId?: string;
  /** Per-request HTTP timeout in milliseconds (default: 60000). */
  requestTimeoutMs?: number;
  /** Maximum transient 429/503 retries for safe/idempotent requests (default: 4). */
  maxRetries?: number;
  /** Custom HTTP fetch transport. */
  fetch?: typeof globalThis.fetch;
}
```

### Create Options

| Option | Notes |
| --- | --- |
| `sizeClass` | `xs` (`1 vCPU / 2048 MiB`), `sm` (`1 / 2048`), `md` (`2 / 4096`), or `lg` (`4 / 8192`) on `corevelos-base`. `xl` and `2xl` are `unknown` (pass native `cpu`/`memory` on larger clusters or self-hosted hosts); `3xl` is `unsupported`. |
| `cpu`, `memory` | Native overrides: `cpu` in millicores (multiples of `1000`, or whole vCPUs `1–64`) and `memory` in MiB (multiples of `128`). Cannot be combined with `sizeClass`. |
| `rootfsSize` | Optional writable rootfs scale-up size (Kubernetes quantity multiple of `512Mi`, e.g. `"10Gi"`, `"20Gi"`). |
| `timeout` | Sandbox lifetime in milliseconds, rounded up to whole seconds. Renewable with `sandbox.extendLifetime(ms)`. |
| `envs`, `metadata` | Environment variables for commands; key-value labels (non-string values are JSON-encoded). |
| `templateId`, `snapshotId` | Boot from a template ID/alias or a `snap-...` snapshot ID (mutually exclusive). |
| `volumes` | Persistent volume mounts (`{ volume, mountPath, readOnly? }`) attached at boot; also supports live `sandbox.attachVolume()`. |
| `exposure` | `'restricted'` (default, token-gated) or `'public'`. Fixed at creation time. |
| `autoPause`, `autoResume` | Freeze idle MicroVMs automatically and wake transparently on inbound traffic. |
| `network` | Layer-7 egress policy with SNI/host/path matching and secret header injection. |
| `signal` | `AbortSignal` to cancel sandbox creation. |

## Features

- **Commands & Streaming**: `runCommand` runs shell commands via the authenticated control plane (2 min default for foreground commands, 10 min default and hard cap for `background: true`, up to 10 minutes max per command). Passing `onStdout`/`onStderr` streams live chunks over SSE.
- **Interactive Processes**: `startProcess` launches a native detached process with live SSE streaming, writable stdin (`write` / `closeStdin`), `status`, `wait`, and `kill` (10 min hard cap per process; `kill()` always force-kills with `SIGKILL` because Corevelos's kill endpoint does not accept a signal parameter).
- **Native Filesystem**: `readFile`, `writeFile`, `mkdir`, `readdir`, `exists`, and `remove` use Corevelos's binary-safe file transfer routes (up to 32 MiB per file).
- **Preview URLs**: `getUrl({ port, protocol })` mints a short-lived signed per-port URL on `restricted` sandboxes (default), or returns `https://{port}-{sandboxId}.{domain}` on `public` sandboxes. Supports `http`, `https`, `ws`, and `wss`.
- **Pause & Resume**: `sandbox.pause()` and `sandbox.resume()` keep full guest RAM, running processes, and filesystem state (`pauseCapabilities: { memory: true }`).
- **Snapshots & Forking**: `provider.snapshot.create()` captures live full-VM (`scope: 'full'`) or disk-only (`scope: 'disk'`) snapshots without stopping the source. Any number of independent sandboxes can boot from one snapshot via `snapshotId`.
- **Templates & Volumes**: Build MicroVM templates from OCI container images with `provider.template.create({ image })` and manage persistent volumes with `provider.volume.*`.
- **Native Escape Hatch**: Access the underlying `corevelos` SDK `Sandbox` and `CorevelosClient` via `sandbox.getInstance()`.

## Limitations

- Passing a raw container `image` directly to `instances.create()` is not supported; build a template via `provider.template.create({ image })` first and boot with `templateId`.
- Port `exposure` (`'public'` vs `'restricted'`) is fixed at sandbox creation time.
- `sizeClass` applies to the default `corevelos-base` template; custom templates and restored snapshots keep their own sizing bounds.
- Background commands (`runCommand({ background: true })`) and `startProcess` are hard-capped at 10 minutes per process even though a sandbox itself can live up to 24 hours.
