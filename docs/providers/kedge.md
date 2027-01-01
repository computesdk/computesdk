---
description: >-
  Run commands and manage files, snapshots and volumes in Kedge sandbox VMs with ComputeSDK.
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

# Kedge

Run commands and manage files in an isolated [Kedge sandbox VM](https://kedge.dev/docs/sandboxes) with ComputeSDK.

## installation and setup

Run `kedge login` with the [Kedge CLI](https://kedge.dev/docs/quickstart). Install both packages and create a one-hour [sandbox token](https://kedge.dev/docs/api#authentication).

```bash
npm install computesdk @computesdk/kedge
export KEDGE_API_KEY="$(kedge token sdk --actions sandbox --expires 1h)"
```

Token holders can run commands in any sandbox on the account or delete it. Use a dedicated account for CI.

## usage

Save this as `hello.mjs` and run `node hello.mjs` in the same shell.

```typescript
import { compute } from 'computesdk'
import { kedge } from '@computesdk/kedge'

const client = compute({ provider: kedge({}) })
const sandbox = await client.instances.create({ timeout: 600_000 })

try {
  await sandbox.filesystem.writeFile('/tmp/hello.js', 'console.log("Hello from Kedge")')
  const { stdout, stderr, exitCode } = await sandbox.runCommand('node /tmp/hello.js')
  if (exitCode !== 0) throw new Error(stderr || `Node exited with code ${exitCode}`)
  console.log(stdout.trim())
} finally {
  await sandbox.destroy()
}
```

## configuration

Pass provider defaults to `kedge()`. Explicit credentials and API URLs override the environment.

| Option | Default | Purpose |
| --- | --- | --- |
| `apiKey` | `KEDGE_API_KEY`, then `KEDGE_TOKEN` | Sandbox token |
| `baseUrl` | `KEDGE_API_URL`, then `https://api.kedge.dev/api` | API endpoint |
| `runtime` | `node20` (Node.js 22) | Default [runtime](https://kedge.dev/docs/sandboxes#runtimes) |
| `network` | Server policy | Set `false` to disable outbound traffic |
| `http2` | On for HTTPS without a proxy | Set `false` to use `fetch` with a custom Undici dispatcher |
| `preconnect` | `KEDGE_PRECONNECT`, otherwise on | Connect before the first request. Set `false` to connect on first use |
| `ioThreads` | `KEDGE_IO_THREADS`, otherwise 2 on machines with 4 or more CPUs | Node.js worker threads that send concurrent HTTP/2 requests: up to 8, or `0` for none |

If `KEDGE_API_KEY` or `KEDGE_TOKEN` is set, the provider starts connecting as soon as it's imported, so your first request spends less time on DNS and TLS. Its worker threads start then too. Each one uses about 15 MB of memory and sends about 50 small health requests to warm up. They stop after 30 seconds without a request and start again when needed. None of this keeps your script running.

Options passed to `kedge()` come too late to stop this. Set `KEDGE_PRECONNECT=0` to wait for the first request, or `KEDGE_IO_THREADS=0` to never start threads.

When `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` is set (uppercase or lowercase), the provider uses `fetch`. Your runtime handles proxy support and `NO_PROXY`. Set `KEDGE_DISABLE_H2=1` before import to turn off HTTP/2.

Commands, file transfers and other sandbox operations go straight to the machine running the sandbox when possible, and through the API otherwise. The provider never repeats a command that may have run. If your network has an allowlist, add `*.kedge.cloud` to use the faster direct route.

Downloads always use `fetch`, as do writes of 1 MiB or more. Smaller writes and deletes can reuse HTTP/2 connections. The provider handles compression automatically.

### sandbox options

Pass options to `client.instances.create()`. For example, `{ runtime: 'python3', sizeClass: 'md', network: false }` selects Python, 2 vCPUs and 4 GiB of RAM with outbound traffic disabled.

| Option | Behavior |
| --- | --- |
| `runtime` | Choose `node20`, `python3`, `ruby`, `deno`, `bash` or `cc`. `templateId` also accepts these names. |
| `templateId` | Restore a named snapshot by ID, keeping the original size and runtime. |
| `ports` | Pass `[3000]` or set `preview: true` if you plan to call `getUrl`. No port is exposed until you do. |
| `image` | A runtime name or, on supported hosts, an OCI image such as `ubuntu:24.04`. Commands require `sh`. |
| `sizeClass` | Choose any standard size from `xs` to `3xl`. |
| `cpus`, `memoryMb` | Request 1–32 vCPUs and 256–65,536 MiB. Omit `sizeClass` when setting either value. |
| `cpuBurst` | With `cpus: 1`, `xs` or `sm`, a sandbox can use up to four cores when they're free. Kedge bills all CPU time, and gives the sandbox a quarter of the usual CPU share when the machine is busy. Set `false` with one of those sizes for a hard limit of one core. |
| `scratchMode` | With `'recoverable'`, Kedge tries to bring the sandbox back after a crash or reboot, but a reboot loses memory and processes. With `'ephemeral'`, the whole sandbox can be lost. Don't rely on recovery for restores or sandboxes with volumes. The volumes themselves are unaffected. |
| `network` | Overrides the provider default. With full access, outbound networking is on by default. Set `false` to turn it off, or `true` to require it, because a sandbox can otherwise start offline when capacity is short. Limited preview accounts have no outbound access and receive HTTP 403 for `true`. |
| `timeout` | Lifetime in milliseconds from creation, rounded up to a whole second. Defaults to five minutes. |

There is no maximum `timeout`, so to keep a sandbox up, pass a long one such as `365 * 86_400_000` for a year. Using or pausing a sandbox doesn't extend it, and at the deadline Kedge destroys the VM, even during a command. The adapter doesn't expose `extendLifetime()`. Check `(await sandbox.getInfo()).metadata?.expiresAt` for the deadline.

Commands have a separate ten-minute limit. When the provider uses `fetch`, Node stops waiting for a result after five minutes by default. For a five-second limit, use `sandbox.runCommand('node -v', { timeout: 5000 })`.

## features and limitations

- **Reconnect.** Find IDs with `client.instances.list()`. `client.instances.getById(id)` returns `null` for unknown or expired IDs.
- **Files.** Reads, writes and deletes fall back to shell commands if the file API is unavailable. Directory operations and existence checks always use the shell.
- **Pause and resume.** `await sandbox.pause?.()` preserves memory until `await sandbox.resume?.()`. The sandbox can still expire while paused.
- **Snapshots.** `const snapshot = await client.snapshot.create(sandbox.instanceId)` saves memory and the root filesystem, and keeps the source sandbox. Restore with `{ snapshotId: snapshot.id }`. The copy inherits the runtime, size and CPU burst setting.
- **Volumes.** `const volume = await client.volume.create({ name: 'data' })` creates persistent storage. Mount one writable volume with `{ volumes: [{ volume, mountPath: '/mnt/data' }] }`. Snapshot restores cannot attach volumes.
- **Ports.** With full account access, `await sandbox.getUrl({ port: 3000 })` returns an HTTPS link. Anyone with the link can connect. Use `protocol: 'wss'` for WebSockets, `newToken: true` to rotate the link or `public: true` for a URL without a token. Switching visibility replaces the link.
- **Templates.** Use the provider directly. A template is a named snapshot. Names can repeat, so restore and delete by ID.

```typescript
const provider = kedge({})
const saved = await provider.template.create({ name: 'prepared', sandboxId: sandbox.instanceId })
const copy = await provider.instances.create({ templateId: saved.id })
```

`await provider.template.list()` returns named snapshots. `await provider.template.delete(saved.id)` deletes the underlying snapshot. Each copy needs its own preview URL.

Snapshots and volumes survive sandbox deletion. Use `await client.snapshot.delete(snapshot.id)` and, after detaching the volume, `if (volume.id) await client.volume.delete(volume.id)`.
