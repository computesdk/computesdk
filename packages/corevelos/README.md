# @computesdk/corevelos

[Corevelos](https://corevelos.com) provider for ComputeSDK. Each instance runs in a hardware-isolated Linux MicroVM with live CPU/RAM hotplug, streaming commands, native binary-safe files, signed or public preview URLs, memory-preserving pause/resume, snapshots, templates, and persistent volumes — built on the official [`corevelos`](https://www.npmjs.com/package/corevelos) client.

Works with both **Corevelos Cloud** (`https://api.corevelos.com`) and self-hosted **Corevelos Open Source** deployments via `COREVELOS_API_URL`.

## Installation

```bash
npm install @computesdk/corevelos
```

Requires Node.js 20.19 or later.

## Setup

Create an API key (`cv_...`) in the Corevelos Console ([corevelos.com](https://corevelos.com)) or your self-hosted Corevelos deployment, then set it in your environment:

```bash
COREVELOS_API_KEY=cv_your_api_key
# Optional: point at a self-hosted Corevelos Control Plane (default: https://api.corevelos.com)
# COREVELOS_API_URL=https://api.corevelos.com
```

## Usage

```typescript
import { corevelos } from '@computesdk/corevelos';

const compute = corevelos({
  apiKey: process.env.COREVELOS_API_KEY,
});

// Create a hardware-isolated MicroVM sandbox
const sandbox = await compute.instances.create({
  sizeClass: 'sm',
  timeout: 10 * 60_000,
});

// Run a shell command
const result = await sandbox.runCommand('echo "Hello from Corevelos!"');
console.log(result.stdout);

// Stream live command output
await sandbox.runCommand('for i in 1 2 3; do echo tick $i; sleep 1; done', {
  onStdout: (chunk) => process.stdout.write(chunk),
});

// Read and write files via native REST API
await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hello from corevelos');
const content = await sandbox.filesystem.readFile('/tmp/hello.txt');
console.log(content);

// Get a preview URL for a port
const url = await sandbox.getUrl({ port: 3000 });
console.log(url);

// Clean up
await sandbox.destroy();
```

## Configuration

```typescript
interface CorevelosConfig {
  /** Corevelos API key (cv_...). Falls back to COREVELOS_API_KEY. */
  apiKey?: string;
  /** Control-plane API base URL. Falls back to COREVELOS_API_URL, then https://api.corevelos.com. */
  apiBaseUrl?: string;
  /** Default template ID or alias (defaults to the deployment default, e.g. corevelos-base). */
  template?: string;
  /** Default sandbox lifetime in milliseconds (default: 600000). */
  timeout?: number;
  /** Default port exposure: 'restricted' (default, signed per-port URLs) or 'public'. */
  exposure?: 'public' | 'restricted';
  /** Pause instead of deleting when timeout expires. */
  autoPause?: boolean;
  /** Wake a paused sandbox automatically on inbound HTTP/SDK traffic (requires autoPause: true). */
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

## Create Options

| Option | Notes |
| --- | --- |
| `sizeClass` | `xs` (`1 vCPU / 2048 MiB`), `sm` (`1 / 2048`), `md` (`2 / 4096`), or `lg` (`4 / 8192`) via live hotplug on `corevelos-base`. `xl` and `2xl` are `unknown` (pass native `cpu`/`memory` on larger clusters or self-hosted hosts); `3xl` is `unsupported`. |
| `cpu`, `memory` | Native resource overrides: `cpu` in millicores (multiples of `1000`, or whole vCPUs `1–64`) and `memory` in MiB (multiples of `128`). Cannot be combined with `sizeClass`. |
| `rootfsSize` | Optional writable rootfs scale-up size as a Kubernetes quantity multiple of `512Mi` (e.g. `"10Gi"`, `"20Gi"`). |
| `timeout` | Sandbox lifetime in milliseconds (rounded up to whole seconds). Renewable via `sandbox.extendLifetime(ms)`. |
| `envs`, `metadata` | Environment variables applied to commands; key-value labels (non-string values are JSON-encoded). |
| `templateId`, `snapshotId` | Boot from a template ID/alias or a `snap-...` snapshot ID (mutually exclusive). |
| `volumes` | Create-time persistent volume mounts (`{ volume, mountPath, readOnly? }`). Volumes can also be hot-attached with `sandbox.attachVolume()`. |
| `exposure` | `'restricted'` (default, token-gated) or `'public'`. Fixed at creation time. |
| `autoPause`, `autoResume` | Freeze idle MicroVMs automatically and transparently wake on traffic. |
| `network` | Layer-7 egress policy (SNI/host/path allow, deny, audit, and secret header injection). |
| `signal` | `AbortSignal` to cancel sandbox creation. |

## Features

- **Commands & Streaming**: `runCommand` executes shell commands through the authenticated Corevelos control plane (2 min default for foreground commands, 10 min default and hard cap for `background: true`, up to 10 minutes max per command). Passing `onStdout`/`onStderr` streams live chunks over SSE.
- **Interactive Processes**: `startProcess` launches a native background process with live SSE streaming, writable stdin (`write` / `closeStdin`), `status`, `wait`, and `kill` (10 min hard cap per process; `kill()` always force-kills with `SIGKILL` because Corevelos's kill endpoint does not accept a signal parameter).
- **Native Filesystem**: `readFile`, `writeFile`, `mkdir`, `readdir`, `exists`, and `remove` use Corevelos's binary-safe file transfer APIs (up to 32 MiB per file).
- **Preview URLs**: `getUrl({ port, protocol })` returns a short-lived signed per-port URL on `restricted` sandboxes (default), or a direct `https://{port}-{sandboxId}.{domain}` URL on `public` sandboxes. Supports `http`, `https`, `ws`, and `wss`.
- **Pause & Resume**: `sandbox.pause()` and `sandbox.resume()` preserve full guest memory, running processes, and filesystem state (`pauseCapabilities: { memory: true }`).
- **Snapshots & Forking**: `provider.snapshot.create(sandboxId, { scope })` captures live full-VM snapshots (`scope: 'full'`, default) or filesystem-only snapshots (`scope: 'disk'`) while keeping the source running. Boot multiple independent sandboxes from any snapshot with `snapshotId`.
- **Templates & Volumes**: Build MicroVM templates from OCI container images via `provider.template.create({ image })` and manage persistent volumes via `provider.volume.*`.
- **Escape Hatch**: Access the underlying `corevelos` SDK `Sandbox` and `CorevelosClient` via `sandbox.getInstance()`.

## Limitations

- Raw container `image` refs cannot be passed directly to `instances.create()`; build a template from the OCI image with `provider.template.create({ image })` first and boot using `templateId`.
- Port `exposure` (`'public'` vs `'restricted'`) is fixed at sandbox creation time and cannot be changed afterward.
- `sizeClass` applies to the default `corevelos-base` template; custom templates and restored snapshots keep their own sizing bounds.
- Background commands (`runCommand({ background: true })`) and `startProcess` are hard-capped at 10 minutes per process even though a sandbox itself can live up to 24 hours.

## License

MIT
