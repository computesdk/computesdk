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
| `http2` | On for direct HTTPS connections | Set `false` to use `fetch` with a custom Undici dispatcher |
| `preconnect` | Off | Open HTTP/2 connections when creating the provider |
| `ioThreads` | `KEDGE_IO_THREADS`, otherwise off | Use 2–8 Node.js workers for concurrent HTTP/2 requests |

The provider connects on first use by default. For import-time connections, set the token and either `KEDGE_PRECONNECT=1` or `KEDGE_IO_THREADS=4` in the environment.

When `HTTPS_PROXY`, `HTTP_PROXY` or `ALL_PROXY` is set (uppercase or lowercase), the provider uses `fetch`. Your runtime handles proxy support and `NO_PROXY`. Set `KEDGE_DISABLE_H2=1` before import to disable all direct HTTP/2 connections.

Downloads always use `fetch`, as do writes of 1 MiB or more. Smaller writes and deletes can reuse HTTP/2 connections. The provider handles compression automatically.

### sandbox options

Pass options to `client.instances.create()`. For example, `{ runtime: 'python3', sizeClass: 'md', network: false }` selects Python, 2 vCPUs and 4 GiB of RAM with outbound traffic disabled.

| Option | Behavior |
| --- | --- |
| `runtime` | Choose `node20`, `python3`, `ruby`, `deno`, `bash` or `cc`. `templateId` also accepts these names. |
| `templateId` | Restore a named snapshot by ID, keeping the original size and runtime. |
| `ports` | Pass `[3000]` or set `preview: true` to request a VM with a port tunnel. Only `getUrl` exposes a port. |
| `image` | A runtime name or, on supported hosts, an OCI image such as `ubuntu:24.04`. Commands require `sh`. |
| `sizeClass` | Choose any standard size from `xs` to `3xl`. |
| `cpus`, `memoryMb` | Request 1–32 vCPUs and 256–65,536 MiB. Omit `sizeClass` when setting either value. |
| `cpuBurst` | One-vCPU sandboxes (`cpus: 1`, `xs`, `sm`) can use up to four cores when enabled. Kedge bills all CPU time and assigns a quarter of the usual scheduling weight under load. |
| `scratchMode` | Cloud Hypervisor defaults to `'recoverable'`. Use `'ephemeral'` to skip disk barriers and automatic crash recovery for disposable work. Forks and restores inherit the mode. Attached volumes keep their own write policy. |
| `network` | Overrides the provider default. Limited preview accounts receive HTTP 403 on creation or restore with `network: true`. Omit it or set it to `false`. |
| `timeout` | Idle timeout in milliseconds, rounded to whole seconds. Defaults to five minutes. Foreground commands renew it. Set `hardDeadline: true` for a fixed lifetime. |

The maximum idle timeout is 24 hours. Background processes don't reset it. The adapter doesn't expose `extendLifetime()`. Check `(await sandbox.getInfo()).metadata?.expiresAt` for the current deadline.

Commands have a separate ten-minute limit. For a five-second limit, use `sandbox.runCommand('node -v', { timeout: 5000 })`.

## features and limitations

- **Reconnect.** Find IDs with `client.instances.list()`. `client.instances.getById(id)` returns `null` for unknown or expired IDs.
- **Files.** Reads, writes and deletes fall back to shell commands if the file API is unavailable. Directory operations and existence checks always use the shell.
- **Pause and resume.** `await sandbox.pause?.()` preserves memory until `await sandbox.resume?.()`. The sandbox can still expire while paused.
- **Snapshots.** `const snapshot = await client.snapshot.create(sandbox.instanceId)` saves memory and the root filesystem while the source keeps running. Restore with `{ snapshotId: snapshot.id }`. The copy inherits the runtime, size and CPU burst setting.
- **Volumes.** `const volume = await client.volume.create({ name: 'data' })` creates persistent storage. Mount one writable volume with `{ volumes: [{ volume, mountPath: '/mnt/data' }] }`. Snapshot restores cannot attach volumes.
- **Ports.** With full account access, `await sandbox.getUrl({ port: 3000 })` returns an HTTPS link. Anyone with the link can connect. Use `protocol: 'wss'` for WebSockets, `newToken: true` to rotate the link or `public: true` for a URL without a token. Switching visibility replaces the link. Preview traffic doesn't renew the VM's lease.
- **Templates.** Use the provider directly. A template is a named snapshot. Names can repeat, so restore and delete by ID.

```typescript
const provider = kedge({})
const saved = await provider.template.create({ name: 'prepared', sandboxId: sandbox.instanceId })
const copy = await provider.instances.create({ templateId: saved.id })
```

`await provider.template.list()` returns named snapshots. `await provider.template.delete(saved.id)` deletes the underlying snapshot. Each copy needs its own preview URL.

Snapshots and volumes survive sandbox deletion. Use `await client.snapshot.delete(snapshot.id)` and, after detaching the volume, `if (volume.id) await client.volume.delete(volume.id)`.
