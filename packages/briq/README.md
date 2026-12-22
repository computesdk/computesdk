# @computesdk/briq

[Briq](https://briq.cloud) provider for ComputeSDK. Each instance is a sandbox on its own microVM.

## Installation

```bash
npm install @computesdk/briq
```

Needs Node 22.6 or later (the `@briq-cloud/sdk` client requires it).

## Setup

Create an API key on the **Agents** page of the [Briq dashboard](https://app.briq.cloud), then set it:

```bash
BRIQ_API_KEY=your_briq_api_key
```

## Usage

```typescript
import { briq } from '@computesdk/briq';

const compute = briq({ apiKey: process.env.BRIQ_API_KEY });

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('echo "Hello from Briq!"');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/workspace/hello.txt', 'hi');

// Interactive process
const job = await sandbox.startProcess('cat', { stdin: true });
await job.write('hello\n');
await job.closeStdin();
console.log(await job.wait({ timeout: 5000 }));

await sandbox.destroy();
```

## Configuration

```typescript
interface BriqConfig {
  /** Briq API key. Falls back to the BRIQ_API_KEY environment variable. */
  apiKey?: string;
  /** API address. Falls back to BRIQ_API_URL, then https://api.briq.cloud. */
  baseUrl?: string;
  /** Custom HTTP transport. It must honor AbortSignal; redirects are refused. */
  fetch?: typeof fetch;
}
```

Without a key, the first call fails with the setup steps.

## Create options

| Option | Notes |
|---|---|
| `name` | Lowercase letters, digits and hyphens, 32 characters at most. |
| `envs` | Stored encrypted by Briq. The API must support literal environment values. |
| `metadata` | A JSON object, 1024 characters serialized. Returned by `getInfo`. |
| `directory` | Absolute path used as the working directory. Default `/workspace`. |
| `sizeClass` | `sm`, `md`, `lg` or `xl`. See [Sizes](#sizes). |
| `image` | An OCI image reference (`ubuntu:24.04`) to boot instead of the sandbox image. Commands and the filesystem work; `startProcess` needs Node in the image and is refused otherwise. The image needs `sh`, `mkdir` and `sleep`, and `python3` for filesystem metadata calls. `getById`, `list` and `destroy` reach it from any process, through the image recorded on it. |
| `snapshotVolume` | `true`, or `{ gb }` (1 to 100, default 4): mounts a volume at `/workspace` so the instance can be snapshotted. Not with `envs` or `image`. |
| `snapshotId` | Creates the instance from a snapshot (see [Snapshots](#snapshots)). |
| `signal` | Cancels creation. |

`timeout` is accepted and ignored: Briq has no lifetime cap. Other options are refused before anything
is created: templates, `resources`, `volumes` and `egress`.

## Filesystem paths

A relative path resolves against the instance's working directory (`directory`, `/workspace` by
default), where its commands run too. Reading through a symbolic link follows it.

## Snapshots

`snapshotVolume: true` mounts a 4 GB volume at `/workspace`; set another size with
`snapshotVolume: { gb: 20 }`. The volume counts against your plan's disk on every instance that
holds it, snapshots and restores included, until that instance or snapshot is deleted.

A snapshot is a stopped fork of an instance created with `snapshotVolume`: Briq copies the disk of
the running source, the `/workspace` volume and the rest of the root disk, and leaves the source
running. A restore is a new instance forked from the snapshot, which stays as it was. Memory,
running processes and the memory-backed mounts (`/run`, `/dev`) are not kept, `/tmp` is emptied
when the restored instance boots, and Briq writes `/etc/hosts`, `/etc/hostname` and
`/etc/resolv.conf` anew at every boot, so changes to them do not survive. The copy is taken while the source runs: write what must
survive and let it settle before snapshotting; a filesystem sync is attempted, not guaranteed.

```typescript
const source = await compute.instances.create({ snapshotVolume: true });
await source.filesystem.writeFile('notes.txt', 'kept');

const snapshot = await compute.snapshot.create(source.instanceId);
const restored = await compute.instances.create({ snapshotId: snapshot.id });
console.log(await restored.filesystem.readFile('notes.txt'));

await compute.snapshot.delete(snapshot.id);
```

A snapshot holds a copy of the disk until it is deleted and is a stopped Briq named `snap-…` in
your account (the dashboard lists it; only a stopped fork of a `snapshotVolume` instance, named for the instance it was
taken from, counts as a snapshot, and `snap-` names are refused for anything else; a fork made by
hand outside this adapter under exactly such a name from that instance is taken for one). Delete it with `snapshot.delete`.

A restored instance keeps its snapshot's size and image, and takes no `envs`. A snapshot taken with
an earlier release of this adapter stays listed, restorable and deletable after the release changes
the sandbox image; `startProcess` on an instance restored from it is refused if that image's Node
differs from the current one.

## Sizes

| `sizeClass` | Briq size |
|---|---|
| `sm` | `small` (the default) |
| `md` | `medium` |
| `lg` | `large` |
| `xl` | `xlarge` |

`xs` and `2xl` have no Briq size: they fail with `unsupported` before any request. Without a
`sizeClass`, the instance is `small`. Your Briq plan decides which sizes you can use. `resources` is refused.

## Capabilities

| Capability | Supported | Notes |
|---|---|---|
| `runCommand` | Yes | Output streams live. Default timeout 30 seconds, maximum one hour. Output is limited to 8 MiB. A foreground command over 32 KiB is sent to the shell on stdin, up to 512 KiB (with output callbacks, the JSON-encoded request must also stay under 1 MiB). |
| `runCommand` with `background` | Yes | Detached with `nohup`; returns exit code 0 once started. No output, no handle. Use `startProcess` to manage a process. |
| `startProcess` | Yes | stdin, status, wait, kill and callbacks. |
| Filesystem | Yes | UTF-8 text. Listings refuse symbolic links. |
| `getUrl` | Yes | A private HTTP preview. One port per instance: a new port replaces the old one. |
| `list` | Yes | Instances this provider created, found by their label. |
| Snapshots | Yes | Disk copy of a `snapshotVolume` instance, see [Snapshots](#snapshots). A snapshot is not listed by `instances.list()` or returned by `instances.getById()`. |
| Templates, volumes | No | |

## Behavior

- Instances run the Briq sandbox image, Linux amd64, on Briq's `small` size unless you pass a `sizeClass` (see Sizes).
- Each instance has its own network, so instances cannot reach each other by name.
- A command that times out is stopped. It is never run a second time.
- When the outcome of a command is unknown, the call fails instead of returning a guess.

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
