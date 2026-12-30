# @computesdk/getrollouts

[getrollouts.dev](https://getrollouts.dev) provider for [ComputeSDK](https://computesdk.com). Firecracker microVM sandboxes with an E2B-compatible API, hosted in Switzerland.

The provider talks to the getrollouts.dev API directly over one shared HTTP/2 connection per process. Creating a sandbox and running a command are plain REST calls on `api.getrollouts.dev`, so a burst of sandboxes needs one TLS handshake in total instead of new connections per sandbox. The package has no runtime dependencies beyond the ComputeSDK framework.

## Install

```bash
npm install @computesdk/getrollouts
```

## Usage

```typescript
import { getrollouts } from '@computesdk/getrollouts'

const compute = getrollouts({
  apiKey: process.env.GETROLLOUTS_API_KEY,
})

const sandbox = await compute.instances.create()

const result = await sandbox.runCommand('node -v')
console.log(result.stdout)

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'world')
const content = await sandbox.filesystem.readFile('/tmp/hello.txt')

await sandbox.destroy()
```

## Configuration

| Option | Env var | Default | Description |
|---|---|---|---|
| `apiKey` | `GETROLLOUTS_API_KEY` | required | API key from [getrollouts.dev](https://getrollouts.dev) |
| `domain` | `GETROLLOUTS_DOMAIN` | `getrollouts.dev` | Platform domain; the API is `https://api.<domain>` |
| `timeout` | | `300000` | Sandbox lifetime in milliseconds |
| `templateId` | | `base` | Template used when `create()` gets no `templateId` |
| `sizeTemplates` | | public size templates | Template per standard `sizeClass` (see below) |
| `lifetimePlan` | | | `trial` or `paid`: declares that plan's lifetime limit (1 h or 24 h) instead of the trial's |
| `user` | | `root` | User that runs commands and owns written files: `root` or `user` |
| `maxFileBytes` | | `536870912` | Largest file `readFile` reads into memory (512 MiB); a larger one throws `ResponseTooLargeError` |

## Sandbox API

```typescript
// Commands (stdout, stderr and exit code are returned when the command ends)
const r = await sandbox.runCommand('ls -la /tmp', { cwd: '/tmp', env: { FOO: 'bar' }, timeout: 30_000 })
await sandbox.runCommand('python3 -m http.server 3000', { background: true })

// Files (binary-safe, streamed through the sandbox's file API)
await sandbox.filesystem.writeFile('/tmp/a.txt', 'hello')
await sandbox.filesystem.readFile('/tmp/a.txt')
await sandbox.filesystem.mkdir('/tmp/dir')
await sandbox.filesystem.readdir('/tmp')
await sandbox.filesystem.exists('/tmp/a.txt')
await sandbox.filesystem.remove('/tmp/dir')

// Public URL of a port inside the sandbox
const url = await sandbox.getUrl({ port: 3000 }) // https://3000-<sandboxId>.getrollouts.dev

// Pause keeps memory, files and running processes; resume continues the same sandbox
await sandbox.pause()
await sandbox.resume()

// Info, lookup and cleanup
await sandbox.getInfo()
await compute.instances.getById(sandbox.sandboxId)
await compute.instances.list()
await sandbox.destroy()
```

## Templates and sizes

A template fixes CPU and memory. `create({ templateId })` boots any template your team can use; the default is `base`. The standard `sizeClass` option boots the platform's public size templates, built from `base`:

| `sizeClass` | Template | vCPU | Memory |
|---|---|---|---|
| `sm` | `size-1c2g` | 1 | 2 GiB |
| `md` | `size-2c4g` | 2 | 4 GiB |
| `lg` | `size-4c8g` | 4 | 8 GiB |
| `xl` | `size-8c16g` | 8 | 16 GiB |

```typescript
await compute.instances.create({ sizeClass: 'md' })
```

To boot your own template for a size, map it in `sizeTemplates`; it replaces the default for that size:

```typescript
const compute = getrollouts({
  apiKey: process.env.GETROLLOUTS_API_KEY,
  sizeTemplates: { md: 'my-template-2cpu-4gb' },
})
await compute.instances.create({ sizeClass: 'md' })
```

Other sizes (`xs`, `2xl`, `3xl`) report `unconfigured` until you map a template.

## Snapshots

`compute.snapshot.create(sandboxId)` takes a snapshot of a running sandbox, memory and filesystem together. The source keeps running. A snapshot is a template on getrollouts, so every sandbox created from its ID starts with the processes, memory and files the source had.

```typescript
const snapshot = await compute.snapshot.create(sandbox.sandboxId, { name: 'after-install' })
const restored = await compute.instances.create({ snapshotId: snapshot.id })
try {
  console.log((await restored.runCommand('ls node_modules | wc -l')).stdout)
} finally {
  await restored.destroy()
  await compute.snapshot.delete(snapshot.id)
}

await compute.snapshot.list() // every snapshot of the team
```

- One snapshot restores into any number of sandboxes, and it outlives its source.
- A snapshot fixes CPU and memory like any template, so `sizeClass` cannot be combined with `snapshotId`.

## Volumes

A volume is persistent storage of the team that outlives sandboxes. Mount it at create time:

```typescript
const volume = await compute.volume.create({ name: 'cache' })
const sandbox = await compute.instances.create({ volumes: [{ volume, mountPath: '/mnt/cache' }] })
await compute.volume.list()
await compute.volume.delete(volume.id)
```

`volume` takes a `Volume` from `compute.volume`, a volume ID or a volume name. Mounts are read-write; `readOnly: true` is refused.

## Limitations

- Command output is returned when the command finishes; `onStdout`/`onStderr` receive it once at the end, not while it runs.
- One command may run for at most 600 seconds; longer work runs with `background: true`.
- The client uses HTTP/2 (Node.js `node:http2`), so it needs Node.js and does not run in browsers or edge runtimes.
