# @computesdk/isorun

[Isorun](https://isorun.ai) provider for [ComputeSDK](https://computesdk.com). Isolated Linux VM sandboxes for running untrusted and AI-generated code, billed by the second.

## Install

```bash
npm install @computesdk/isorun
```

## Usage

```typescript
import { isorun } from '@computesdk/isorun'

const compute = isorun({
  apiKey: process.env.ISORUN_API_KEY,
})

const sandbox = await compute.instances.create({ runtime: 'node' })

const result = await sandbox.runCommand('node -v')
console.log(result.stdout) // v22.x.x

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'world')
const content = await sandbox.filesystem.readFile('/tmp/hello.txt')

await sandbox.destroy()
```

## Configuration

| Option | Env var | Default | Description |
|---|---|---|---|
| `apiKey` | `ISORUN_API_KEY` | required | API key from [app.isorun.ai](https://app.isorun.ai) |

## Sandbox API

```typescript
// Execute commands
const cmd = await sandbox.runCommand('echo hello', { env: { FOO: 'bar' }, cwd: '/tmp' })

// Filesystem
await sandbox.filesystem.writeFile('/app/data.json', JSON.stringify({ key: 'value' }))
const data = await sandbox.filesystem.readFile('/app/data.json')
const entries = await sandbox.filesystem.readdir('/app')
const exists = await sandbox.filesystem.exists('/app/data.json')
await sandbox.filesystem.mkdir('/app/output')
await sandbox.filesystem.remove('/app/output')

// Lifecycle
const info = await sandbox.getInfo()
const all = await compute.instances.list()
await sandbox.extendLifetime(600_000) // destroyed 10 minutes from now (default lifetime: 5 minutes)
await sandbox.destroy()
```

## Beyond the standard interface

The `isorun` SDK exposes a few capabilities that don't have slots in the standard ComputeSDK interface — fork (`sandbox.fork(n)`), hibernate/resume (`sandbox.hibernate()` / `sandbox.resume()`), and turning the auto-destroy timer off (`sandbox.setTimeout(0)`). Reach the underlying instance via:

```typescript
const native = sandbox.getInstance() // returns the raw Sandbox
await native.fork(4)
await native.hibernate()
```

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
