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
| `cpu`, `memory` (MB), `disk` (GB) | | server default shape |
| `timeout` (ms) | | server default lifetime |

Per-create `image`, `templateId` (a saved Tangle template), `runtimeBackend`, `cpu`, `memory`, `disk`, `timeout`, `name`, `envs`, `metadata`, `ephemeral` and `idempotencyKey` override the defaults. `ephemeral: true` gives the sandbox a scratch home directory whose contents are lost when it restarts.

For command and filesystem workloads, use `tangle({ agent: false })` or pass `{ agent: false }` to an individual `instances.create()`. This skips managed agent startup and model credentials. Use `agent: true` on a create that needs the managed agent or startup scripts. The per-create value takes precedence.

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
- `runCommand` with `cwd`, `env`, `timeout` and `background`; a foreground command up to 240000 ms (4 minutes: the runtime caps one exec at 10 minutes and Node's fetch waits at most 300 s for a reply) runs as one exec; a longer or untimed one runs as a shell job, killed only at its `timeout` (exit code 124); a background command has no limit unless `timeout` is set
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
