# @computesdk/superserve

Superserve provides sandbox infrastructure to run code in isolated cloud
environments powered by Firecracker MicroVMs.

## Installation

```bash
npm install computesdk @computesdk/superserve
```

## Setup

1. Get your Superserve API key from [console.superserve.ai](https://console.superserve.ai).
2. Set the environment variable:

```bash
export SUPERSERVE_API_KEY=your_api_key_here
```

## Quick Start

```typescript
import { compute } from 'computesdk';
import { superserve } from '@computesdk/superserve';

compute.setConfig({
  provider: superserve({ apiKey: process.env.SUPERSERVE_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.destroy();
```

Or call the provider factory directly:

```typescript
import { superserve } from '@computesdk/superserve';

const provider = superserve({ apiKey: process.env.SUPERSERVE_API_KEY });
const sandbox = await provider.sandbox.create();
```

## Configuration

```typescript
superserve({
  apiKey: string,      // optional, falls back to SUPERSERVE_API_KEY
  baseUrl: string,     // optional, falls back to SUPERSERVE_BASE_URL,
                       //   then the @superserve/sdk default
  timeout: number,     // ignored — see "Timeouts and pausing" below
})
```

### Timeouts and pausing

In ComputeSDK a timeout **ends** a sandbox; pausing keeps it. Superserve has
no delete-at-time timer — its `timeoutSeconds` and `idleTimeoutSeconds`
pause the sandbox, and `autoDeleteSeconds` arms on every pause, including
ones you asked for — so this adapter does not map `timeout` to any of them.
Enforce a lifetime by calling `destroy()` (ComputeSDK's platform does this
at the sandbox's timeout). To use Superserve's own pause timers, pass
`timeoutSeconds` or `idleTimeoutSeconds` as create options.

## Features

| Feature | Supported |
|---|---|
| Sandbox lifecycle (create / connect / list / destroy) | ✅ |
| Command execution with cwd, env, and timeout | ✅ |
| Live command output (`onStdout` / `onStderr`) | ✅ |
| Filesystem (read, write, mkdir, readdir, exists, remove) | ✅ |
| Templates (boot from named template) | ✅ |
| Snapshots (create, list, delete, boot from snapshot) | ✅ |
| Preview URLs (`getUrl`) | ✅ |
| Pause / resume (memory, processes and files preserved) | ✅ `instance.pause()` / `instance.resume()` |
| Persistent volumes (create / get / list / delete, mount / detach) | ✅ Requires volume-enabled account and prepared template |
| Template build (`template.create`) | ❌ Use `@superserve/sdk` `Template.create` |

## API Reference

### Persistent volumes

Volume mounts require a template with the Superserve volume runtime installed
at build time and volumes enabled for the account.

```typescript
const volume = await provider.volume!.create({
  name: 'project-data',
  sizeBytes: 1024 ** 3,
});
const sandbox = await provider.instances.create({
  templateId: 'my-volume-runtime',
  volumes: [{ volume, mountPath: '/mnt/data' }],
});

await sandbox.detachVolume!(volume, '/mnt/data');
await sandbox.destroy();
await provider.volume!.delete(volume.id!);
```

Volumes can also be mounted on a running instance with
`await sandbox.attachVolume!(volume, '/mnt/data')`. References accept an ID,
name, or handle returned by `provider.volume`. Supply the mount path when
detaching a volume with more than one mount on the instance.

### `sandbox.create(options?)`

Boots a new microVM. Common options:

```typescript
await compute.instances.create({
  templateId: 'superserve/python-3.11',    // optional, defaults to superserve/base
  idleTimeoutSeconds: 600,                  // optional: Superserve's own idle auto-pause
  envs: { API_KEY: 'value' },
  name: 'my-sandbox',
  metadata: { source: 'ci' },
});
```

Curated templates include `superserve/base`, `superserve/python-3.11`,
`superserve/node-22`, and others — see the
[Superserve docs](https://docs.superserve.ai) for the full list.

Pass `snapshotId` instead of `templateId` to boot from a snapshot (see
[Snapshots](#snapshots)).

### `sandbox.runCommand(command, options?)`

```typescript
const result = await sandbox.runCommand('npm install', {
  cwd: '/app',
  env: { NODE_ENV: 'production' },
  timeout: 120_000,
});

console.log(result.exitCode);
console.log(result.stdout);
console.log(result.stderr);
```

Pass `onStdout` / `onStderr` to receive output while the command runs:

```typescript
await sandbox.runCommand('npm test', {
  onStdout: (data) => process.stdout.write(data),
  onStderr: (data) => process.stderr.write(data),
});
```

### `sandbox.getUrl({ port })`

```typescript
await sandbox.runCommand('python3 -m http.server 8000', { background: true });
const url = await sandbox.getUrl({ port: 8000 });
```

`getUrl` publishes the port and returns its preview URL. Published ports are
public by default. Ports must be between 1024 and 65535; port 49983 is
reserved. For private previews and access tokens, use the preview API on
`sandbox.getInstance()` — see the
[preview URL guide](https://docs.superserve.ai/sandbox/preview-urls).

### `sandbox.filesystem`

```typescript
await sandbox.filesystem.writeFile('/app/config.json', '{"key":"value"}');
const text = await sandbox.filesystem.readFile('/app/config.json');
await sandbox.filesystem.mkdir('/app/data');
const entries = await sandbox.filesystem.readdir('/app');
const present = await sandbox.filesystem.exists('/app/config.json');
await sandbox.filesystem.remove('/app/config.json');
```

`readFile` and `writeFile` go directly to the per-sandbox data plane.
`mkdir`, `readdir`, `exists`, and `remove` are implemented via shell
commands run through `sandbox.runCommand`.

### `sandbox.getInfo()` / `sandbox.destroy()`

```typescript
const info = await sandbox.getInfo();
console.log(info.id, info.status);

await sandbox.destroy();
```

Status mapping: Superserve's `paused` and `deleted` states are reported as
ComputeSDK's `stopped`, `failed` as `error`, and every other state as
`running`.

### `provider.sandbox.list()` and `getById(id)`

```typescript
const items = await provider.sandbox.list();      // read-only, no side effects
const sandbox = await provider.sandbox.getById(items[0].instanceId);
```

`list()` is read-only — it returns `InstanceInfo` stubs without opening a
session. To actually operate on a listed entry, call `getById(id)`.

`getById()` never resumes a sandbox. A paused one is returned paused (its
instance `status` is `paused`) and wakes on `instance.resume()` or on the
first command, file or desktop call made through it. A live one is
connected as usual; a deleted one returns `null`.

### Templates

```typescript
const templates = await provider.template!.list();
```

To **create** a template, use `@superserve/sdk` directly — templates
require a build spec (`from` + `steps`), which the ComputeSDK
`template.create({ name })` shape doesn't carry.

### Snapshots

```typescript
const snapshot = await provider.snapshot!.create(sandbox.instanceId, {
  name: 'before-upgrade',
});

// Boot a new sandbox from it; processes that were running continue.
const fork = await provider.sandbox.create({ snapshotId: snapshot.id });

const snapshots = await provider.snapshot!.list({ instanceId: sandbox.instanceId });
await provider.snapshot!.delete(snapshot.id);
```

A snapshot saves a sandbox's memory and disk and is kept until deleted, even
after the original sandbox is gone. Snapshots are listed per sandbox: pass
`instanceId` to `list()`, which returns an empty list without it.
`snapshot.create()` connects to the sandbox first, which resumes it if it is
paused. See the
[snapshots guide](https://docs.superserve.ai/sandbox/snapshots).

## Error Handling

Common errors and how to recover:

```typescript
try {
  const sandbox = await compute.instances.create();
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);

  if (msg.includes('authentication')) {
    // Bad or missing SUPERSERVE_API_KEY
  } else if (msg.includes('quota') || msg.includes('limit')) {
    // Team has hit its concurrent-sandbox cap
  } else {
    // Network or transient platform error — safe to retry with backoff
  }
}
```

Authentication failures are normalized into a single user-facing message
regardless of underlying cause (HTTP 401, missing key, `AuthenticationError`
from the SDK).

## Examples

A runnable example lives in [`examples/basic`](../../examples/basic):

```bash
cd examples/basic
export SUPERSERVE_API_KEY=your_key
pnpm superserve
```

## Learn more

- [Superserve docs](https://docs.superserve.ai)
- [`@superserve/sdk`](https://www.npmjs.com/package/@superserve/sdk)
- [ComputeSDK](https://github.com/computesdk/computesdk)

## License

MIT

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
