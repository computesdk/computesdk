# @computesdk/tangle

[Tangle Sandbox](https://sandbox.tangle.tools) provider for ComputeSDK: isolated Linux sandboxes with command execution, filesystem access and port URLs, built on the `@tangle-network/sandbox` SDK.

## Installation

Requires Node.js 20.19 or newer.

```bash
npm install @computesdk/tangle
```

## Configuration

| Option | Environment variable | Default |
|---|---|---|
| `apiKey` | `TANGLE_API_KEY` | required |
| `baseUrl` | `TANGLE_SANDBOX_BASE_URL` | `https://sandbox.tangle.tools` |
| `image` | | server default image |
| `agent` | | server default |
| `runtimeBackend` (`docker` or `firecracker`) | | platform placement |
| `user` (`root`) | | the sandbox's default user |
| `cpu`, `memory` (MB), `disk` (GB) | | server default shape |
| `timeout` (ms) | | server default lifetime |

Per-create `image`, `templateId` (a saved Tangle template), `runtimeBackend`, `user`, `cpu`, `memory`, `disk`, `timeout`, `name`, `envs`, `metadata`, `ephemeral` and `idempotencyKey` override the defaults. `ephemeral: true` gives the sandbox a scratch home directory whose contents are lost when it restarts.

For command and filesystem workloads, use `tangle({ agent: false })` or pass `{ agent: false }` to an individual `instances.create()`. This skips managed agent startup and model credentials. Use `agent: true` on a create that needs the managed agent or startup scripts. The per-create value takes precedence.

### Running as root

Commands run as a user without root rights by default. Use `tangle({ user: 'root' })`, or pass `{ user: 'root' }` to an individual `instances.create()`, to run every command as root:

```typescript
const sandbox = await compute.instances.create({ user: 'root' });
console.log((await sandbox.runCommand('id -u')).stdout); // 0
```

- Root belongs to the sandbox's own user namespace. It can install packages, change system files and mount file systems inside the sandbox. It cannot create device nodes or load kernel modules.
- A root sandbox runs on the Firecracker runtime. With `runtimeBackend: 'docker'` the create is refused.
- What root changes outside the home folder, such as installed packages or a new top-level folder, is seen by other commands only, also through `runCommand`'s `cwd` option. `filesystem` calls, interactive terminals, agents and the sandbox's own Docker don't see it.
- A sandbox created from a snapshot gets the home folder only. Keep what you need there, and install packages again after a restore.
- A root sandbox isn't taken from ready stock, so its create takes longer than a default one.
- The choice is made at create and holds for the life of the sandbox. Interactive terminals keep the default user.

## Usage

```typescript
import { tangle } from '@computesdk/tangle';

const compute = tangle({ apiKey: process.env.TANGLE_API_KEY });

const sandbox = await compute.instances.create({ image: 'node:22' });
try {
  const result = await sandbox.runCommand('node --version');
  console.log(result.stdout);

  await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Tangle');
  console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

  console.log(await sandbox.getUrl({ port: 3000 }));
} finally {
  await sandbox.destroy();
}
```

### Named workspaces

Pass `{ workspace: { name: 'alice' }, cwd: 'checkout' }` to `compute.instances.create()` to start in a subdirectory of a durable workspace. An inline `backend.profile.workspace` selects the same workspace. When both names are supplied they must agree. Omit both to keep the default. A name selects storage within the sandbox and grants no access to another user.

A named workspace requires durable storage and server confirmation. You can also set `backend`, `cwd` and `ownerContext` independently. Use the Tangle provider directly or pin it in a multi-provider client so another provider cannot receive the profile first.

For a named launch the adapter cleans up only when a receipt confirms a new allocation. If the request specifies `signal` or `egress`, ComputeSDK can delete a returned sandbox during setup. A replay or unconfirmed allocation then returns an error with `resourceId` so the owner can reattach with `instances.getById(resourceId)`.

## Supported operations

- `instances.create`, `getById`, `list` (deleted sandboxes omitted), `destroy`
- `runCommand` with `cwd`, `env`, `timeout` and `background`; a foreground `timeout` defaults to 600000 ms (10 minutes), the runtime's maximum, and must be a whole number of ms from 100 to 600000; a background command has no limit unless `timeout` is set
- `filesystem`: `readFile`, `writeFile`, `mkdir`, `readdir`, `exists`, `remove`
- `getUrl`, through the SDK's port exposure
- `snapshot.create`, `list`, `delete` and `instances.create({ snapshotId })` capture and restore the workspace under `/home/agent`. Capture keeps the source running. Capture always saves workspace files, including when the caller supplies the optional `full` scope hint. Restored processes start fresh. The handle includes the source ID and works across SDK clients.
- A capture can finish before its remote copy is ready. Call `await compute.snapshot.waitUntilReady(id, { timeoutMs: 300_000 })` before deleting the source or restoring on another host. A new client can use the same handle. `metadata.remoteSync` shows the native state when reported.
- Snapshot names up to 84 UTF-8 bytes fit in a Tangle tag. The name is available as `metadata.name` on capture and when listing snapshots from another client.
- `getInstance()` returns the native `SandboxInstance` for other SDK features

## Not supported

- `runtime` names throw; pick an image such as `node:22` or `python:3.12-slim`.

## Tests

```bash
pnpm --filter @computesdk/tangle test
```

Without `TANGLE_API_KEY` the suite runs against ComputeSDK's mock sandbox. With it, every test creates and destroys a real sandbox.

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
