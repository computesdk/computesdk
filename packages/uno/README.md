# @computesdk/uno

[Uno](https://uno.place) provider for [ComputeSDK](https://www.computesdk.com).

Every Uno machine is a full Linux microVM on Firecracker, not a container: systemd, `apt`, passwordless `sudo` and a real disk. It boots from a warm snapshot in seconds. Machines in the **US region run on High-end servers**, on our fastest processors.

## Installation

```bash
npm install @computesdk/uno
```

## Setup

Create an API key in the Uno console (**Settings → API keys**) and add it to your environment:

```bash
UNO_API_KEY=your_uno_api_key
UNO_REGION=us        # optional: 'us' (High-end) or 'nl'; defaults to your account's region
```

Creating machines needs an Uno plan. Machine sizes fit inside your plan's limits (for example, 8 vCPU / 16 GiB needs Pro or Max).

## Usage

```typescript
import { uno } from '@computesdk/uno'

const compute = uno({ apiKey: process.env.UNO_API_KEY, region: 'us' })

const sandbox = await compute.sandbox.create({ vcpus: 8, memoryMiB: 16384 })

const result = await sandbox.runCommand('uname -a && nproc')
console.log(result.stdout)

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Uno')
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'))

await sandbox.destroy()
```

## Configuration

```typescript
interface UnoConfig {
  /** API key. Falls back to UNO_API_KEY. */
  apiKey?: string
  /** API base URL. Falls back to UNO_API_URL, then https://console.uno4.dev. */
  baseUrl?: string
  /** 'us' (High-end) or 'nl'. Falls back to UNO_REGION, then your account's region. */
  region?: string
  /** OS template: 'ubuntu-24.04' (default), 'ubuntu-22.04', 'debian-12'. */
  template?: string
  /** User that commands and files use: 'uno' (default) or 'root'. */
  user?: 'uno' | 'root'
  /** Defaults when create() does not say: 2 vCPU, 2048 MiB, 10 GB disk. */
  vcpu?: number
  ramMb?: number
  diskGb?: number
  /** How long create() waits for the machine to boot. Default 120 000 ms. */
  readyTimeoutMs?: number
  /** Size of a new volume when volume.create() gives no sizeBytes. Default 4 GB. */
  volumeGb?: number
}
```

`create()` reads the size from `vcpus` / `cpus` / `cpu`, `memoryMiB` / `memMiB` / `memoryMb` / `memory` and `diskMiB` / `diskMb`. Memory is rounded up to a multiple of 256 MiB. `templateId` selects the OS template.

`create({ image: 'ubuntu:24.04' })` boots the machine from a public Docker image (Docker Hub or GHCR, linux/amd64, up to 4 GB compressed): the image's `ENV`, `WORKDIR`, `USER` and `ENTRYPOINT`/`CMD` are honoured. The first machine from a new image takes 10–30 s while the image is prepared; later ones start in about a second. A bare word without `:`, `/` or `@` (`ubuntu-24.04`, but also `alpine`) is still a template slug: add a tag (`alpine:latest`) to boot an untagged Docker Hub image.

## How commands run

- Commands run as user `uno` in a login `bash` shell, in the home directory. Use `sudo` for root, or `uno({ user: 'root' })` to run every command and file operation as root (`HOME` and the working directory stay `/home/uno`; files then move through commands, not the file API, so large ones are slower).
- A command can run for up to 1 hour (59 min 50 s as root; `timeout`, default 5 minutes). Long commands are long-polled, so no single HTTP response hangs on proxy time limits. Retries use an idempotency key, so a dropped connection never starts a command twice.
- Up to 256 KiB of stdout and 64 KiB of stderr are returned per command; if either was cut, `stderr` ends with an `[uno] … truncated` line. Command text is limited to 64 KiB: write bigger inputs with `filesystem.writeFile` first.
- `filesystem.readFile` and `writeFile` use Uno's file API (one request per file; files over 64 MiB go as parts) where the API offers it, and shell commands otherwise: then a small file is one command, a large one moves in chunks. Accounts with a direct channel to the machine's server send files there instead of through the API, large ones in parallel parts; nothing to configure, and without it (or if it breaks) files go through the API. Either way there is no size limit, and `writeFile` replaces the file atomically: a failed write never leaves a partial file.
- One command runs on a machine at a time. Concurrent `runCommand` calls on the same machine from one provider instance are queued and start the moment the previous one ends; a command from elsewhere waits while the machine reports `BOX_BUSY`. For truly parallel jobs use one machine per job, or `background: true`.

## Supported

| Feature | |
|---|---|
| create / getById / list / destroy | ✅ |
| runCommand (cwd, env, timeout, background) | ✅ |
| filesystem (read, write, mkdir, readdir, exists, remove) | ✅ (file API where available, else shell) |
| pause / resume | ✅ paused in memory, resumed in milliseconds: memory and running processes survive |
| snapshots: create, list, delete, `create({ snapshotId })`, fork | ✅ disk; memory too with `scope: 'full'` where the account has it (see below) |
| getUrl | port 80 only, at `https://<name>.uno4.dev` |
| volumes: create, get, list, delete, `create({ volumes })` | ✅ one machine at a time (see below) |
| live output streaming, templates API | not yet |

## Pause and snapshots

- `instance.pause()` stops the machine where it runs and keeps its memory on the server; `resume()` picks up in milliseconds, so running processes carry on. A paused machine counts as running. After `pauseInMemoryS` seconds (default 300, set it in `uno({ pauseInMemoryS })`; `0` skips this step) it goes to sleep on disk on its own: it then uses no CPU or RAM, and `resume()` still brings back memory and processes. A command sent to a paused machine wakes it too.
- `snapshot.create(instanceId)` flushes the machine's writes to disk, copies the disk copy-on-write (the source is paused for milliseconds and keeps running) and leaves the copy stopped, without booting it. The snapshot is that stopped machine: it is named `computesdk-snapshot-…`, its id is the machine id, and it uses no CPU or RAM. `instances.list()` does not show it; `snapshot.list()` does.
- `instances.create({ snapshotId })` boots a new machine from a copy of the snapshot's disk, with the snapshot's shape; many instances can come from one snapshot. A live machine's id works as `snapshotId` too: that forks its current disk.
- These snapshots keep the disk, not memory: processes do not survive, and `/tmp` is emptied when an instance boots from the snapshot. Delete snapshots you no longer need with `snapshot.delete(id)`; each counts as a machine on your account while it exists.

- **With memory: `snapshot.create(id, { scope: 'full' })`.** Where the account has memory snapshots, this keeps the machine's memory together with its disk and returns an id like `mem-123`; `metadata.memory` is `true`. Instances created from it carry on from that instant instead of booting, each with its own address, host keys and machine id. The source is paused while its memory is written: under a second as a rule, several seconds if it has slept or been restarted since it was created, or if its latest memory snapshot was deleted. A `name` given to such an instance gets a unique suffix (`copy-1a2b3c4d5e6f`).
  - **It expires**: the API deletes it at `metadata.expiresAt`, 24 hours after it was taken unless the server is set otherwise. Leave `scope` out for a snapshot that must last.
  - An account keeps a limited number of them (10 by default). Past that, and wherever the API refuses one, you get a disk snapshot as above, without `metadata.memory`.
  - Should the memory not load, the machine boots from the snapshot's disk instead: files are there, processes and `/tmp` are not. That is why `snapshot.capabilities` says `memory: false`.
  - Every copy starts with what was in the source's memory, secrets and already seeded random generators included.

## Volumes

- `volume.create({ name, sizeBytes? })` makes a disk that lives apart from machines: deleting a machine keeps the volume and its data. Its size counts toward your plan's disk.
- `instances.create({ volumes: [{ volume, mountPath }] })` attaches it as a second disk, formatted ext4 and mounted at `mountPath` (for example `/data`), owned by user `uno`. The machine is created on the server where the volume is, and boots from its disk instead of a warm snapshot: about a second longer.
- A volume is attached to one machine at a time; a second machine asking for it gets `VOLUME_IN_USE` at once (the error has `volumeHeld: true`, so it is not retried). The API itself waits a few seconds for a machine destroyed a moment ago to let go of the volume. Once the machine is destroyed, the volume is free for the next one.
- A machine with a volume can be paused and resumed. Snapshots and forks of such a machine are refused with `VOLUME_ATTACHED`: they would copy memory that has the volume mounted.
- `volume.delete(idOrName)` waits while a just-destroyed machine still lets go of the volume.

## Links

- Uno: https://uno.place
- API reference: `GET https://console.uno4.dev/api/v1/openapi.yaml`

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
