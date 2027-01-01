---
description: >-
  Tangle Sandbox provider for ComputeSDK - isolated Linux sandboxes with command
  execution, filesystem access and port URLs.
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

# Tangle Sandbox

[Tangle Sandbox](https://sandbox.tangle.tools) provider for ComputeSDK - isolated Linux sandboxes with command execution, filesystem access and port URLs, built on the `@tangle-network/sandbox` SDK.

## Start with the router

[Install the CLI](../getting-started/installation.md#cli), then create a sandbox pinned to Tangle:

```bash
compute new tangle
```

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Tangle key.

To call Tangle directly from your own code with your own credentials, use the adapter package below.

## Installation & Setup

Requires Node.js 20.19 or newer.

```bash
npm install @computesdk/tangle
```

Add your Tangle credentials to a `.env` file:

```bash
TANGLE_API_KEY=your_tangle_api_key
# Optional; defaults to https://sandbox.tangle.tools
TANGLE_SANDBOX_BASE_URL=https://sandbox.tangle.tools
```

## Usage

```typescript
import { tangle } from '@computesdk/tangle';

const compute = tangle({
  apiKey: process.env.TANGLE_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create({ image: 'node:22' });

// Run a command
const result = await sandbox.runCommand('node --version');
console.log(result.stdout);

// Files
await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Tangle');
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

// Public URL for a port
console.log(await sandbox.getUrl({ port: 3000 }));

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface TangleConfig {
  /** API key - if not provided, will use TANGLE_API_KEY env var */
  apiKey?: string;
  /** API endpoint - if not provided, will use TANGLE_SANDBOX_BASE_URL, then https://sandbox.tangle.tools */
  baseUrl?: string;
  /** Default environment ID or OCI image reference, e.g. "node:22" */
  image?: string;
  /** Set 'root' to run every command as root inside the sandbox; omit to keep the default user */
  user?: 'root';
  /** Default CPU cores */
  cpu?: number;
  /** Default memory in MB */
  memory?: number;
  /** Default disk in GB */
  disk?: number;
  /** Default maximum sandbox lifetime in milliseconds */
  timeout?: number;
}
```

Per-create `image`, `templateId` (a saved Tangle template), `user`, `cpu`, `memory`, `disk`, `timeout`, `name`, `envs`, `metadata`, `ephemeral` and `idempotencyKey` override the defaults. `ephemeral: true` gives the sandbox a scratch home directory whose contents are lost when it restarts.

### Running as root

Commands run as a user without root rights by default. Use `tangle({ user: 'root' })`, or `instances.create({ user: 'root' })`, to run every command as root. Root belongs to the sandbox's own user namespace: it can install packages and change system files, but cannot create device nodes or load kernel modules. A root sandbox runs on the Firecracker runtime, and a create that cannot be given root is refused. Interactive terminals keep the default user. Packages and top-level folders that root adds are seen by other commands only, not by `filesystem` calls, interactive terminals or agents, and a sandbox created from a snapshot doesn't have them. A root create takes longer, because it isn't taken from ready stock.

### Durable workspace selection

Use the direct Tangle provider to select a workspace on a managed, durable sandbox. Omit the selector to keep the default.

```typescript
const project = await compute.instances.create({ workspace: { name: 'alice' }, cwd: 'checkout' });
try {
  console.log((await project.runCommand('pwd')).stdout);
} finally {
  await project.destroy();
}
```

An inline `backend.profile.workspace` can also supply the name. Both names must agree if present. Selecting a workspace grants no access to other users. A replay with `signal` or `egress` returns its `resourceId` in an error so the owner can reattach safely using `instances.getById`.

## Supported Operations

| Operation | Support |
|---|---|
| `instances.create` / `getById` / `list` / `destroy` | Yes; `list` omits deleted sandboxes |
| `runCommand` with `cwd`, `env`, `timeout`, `background` | Yes; a foreground `timeout` defaults to 600000 ms (10 minutes), the runtime's maximum, and must be a whole number of ms from 100 to 600000; a background command has no limit unless `timeout` is set |
| `filesystem` (read, write, mkdir, readdir, exists, remove) | Yes |
| `getUrl` | Yes, through the SDK's port exposure |
| Snapshot restore (`snapshotId`) | Yes. Pass the handle returned by `snapshot.create` after `snapshot.waitUntilReady` succeeds. |
| `runtime` names | Not supported; throws. Use an image such as `python:3.12-slim` |

`instance.getInstance()` returns the native `SandboxInstance` for SDK features beyond this mapping.
