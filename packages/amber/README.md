# @computesdk/amber

[Amber Level 0](https://sandbox.agent.cloud) provider for ComputeSDK. It creates hardware-isolated microVM sandboxes, executes commands through Amber's direct Door transport, and moves files with verified byte counts and SHA-256 digests.

The adapter has no Amber SDK dependency. Its control-plane and Door clients use Node.js built-ins, verify signed placement tokens with pinned Ed25519 keys, and verify the Door certificate's SPKI and validity dates before sending a pass or any HTTP bytes.

## Installation and setup

```bash
npm install computesdk @computesdk/amber
```

Sign in with the Amber CLI so `~/.amber/key` exists, or set an API key:

```bash
export AMBER_API_KEY="your_amber_api_key"
```

Credential precedence is `apiKey`, `AMBER_API_KEY`, then `~/.amber/key`. Site URL precedence is `siteUrl` or `baseUrl`, `AMBER_SITE_URL`, `AMBER_SITE_URL` in `~/.amber/door`, then `https://sandbox.agent.cloud`.

## Usage

```typescript
import { amber } from '@computesdk/amber';

const compute = amber({
  apiKey: process.env.AMBER_API_KEY,
});

const sandbox = await compute.instances.create({ sizeClass: 'md' });
try {
  const result = await sandbox.runCommand('node -v');
  console.log(result.stdout);

  await sandbox.filesystem.writeFile('/tmp/demo/hello.txt', 'hello from Amber');
  console.log(await sandbox.filesystem.readFile('/tmp/demo/hello.txt'));
} finally {
  await sandbox.destroy();
}
```

## Configuration

```typescript
interface AmberConfig {
  apiKey?: string;
  siteUrl?: string;
  baseUrl?: string;
  network?: 'none' | 'default' | 'public';
  size?: 'mu' | 's' | 'm' | 'l';
  ttlSeconds?: number | null;
  timeout?: number;
  prewarmSite?: boolean;
  passPubkeys?: string;
}
```

`passPubkeys` is a test and staging override. Production callers should use the built-in pinned Amber signing key.

The adapter sends its site calls over HTTP/2 when the site offers it, so many calls at once share one TLS connection. A new client dials the production site at once, so the TLS handshake can overlap the work before its first call. `prewarmSite: false` turns this off. `prewarmSite: true` turns it on for another site.

## Sizes and networking

| ComputeSDK size | Amber size | Resources |
| --- | --- | --- |
| `xs`, `sm` | `mu` | 1 vCPU, 2 GiB |
| `md` | `s` | 2 vCPU, 4 GiB |
| `lg` | `m` | 4 vCPU, 8 GiB |
| `xl` | `l` | 8 vCPU, 16 GiB |

`2xl` and `3xl` are unsupported because Amber Level 0's largest discrete microVM is `l`.

The default Level 0 network is non-public but still permits the Amber model gateway. Use `egress: 'public'` or `network: 'public'` when the sandbox needs public egress. Use `egress: 'none'` or `network: 'none'` for a sandbox with no network at all: it has no route out, no DNS, and no model gateway. Forks keep the network of their parent.

## Commands, files, and lifecycle

- `runCommand` supports `cwd`, `env`, millisecond timeouts, output callbacks, and native detached background execution. A timeout is rounded up to a whole millisecond. A timeout of 0 or less means no timeout.
- `user: 'root'`, in the provider config or in one `instances.create()`, runs the sandbox's commands as root (user 0, with `HOME=/root`). A command starts in the sandbox home directory unless `cwd` names another. The sandbox keeps its person, and file copies still run as that user. A command in the background cannot run as root. If a root command's timeout passes, or its stream breaks, the host deletes the sandbox, because root can start processes that the command's own kill cannot reach. A fork of a root sandbox runs its commands as root too. On the native handle, `exec(command, { asRoot })` chooses for one command.
- A command with no timeout runs until it ends. The host sends a keepalive frame every 30 seconds, so the adapter gives up a command or copy stream only when it sends nothing for 90 seconds.
- Files use Amber's `copy-in` and `copy-out` frame streams. Reads and writes reject mismatched byte counts or SHA-256 digests.
- A read that breaks or goes silent is tried again, up to 4 streams in all. The next stream resumes where the last one broke when the sandbox can resume, and starts again at byte 0 when it cannot or when the file changed.
- Writes create missing parent directories. A write into a directory that the adapter made or saw skips that step.
- Every filesystem call resolves a relative path against the sandbox home directory (`/home/amber` by default, or the configured `person.home`, or `/home/agent` when `person: null`), the directory that commands run in. `mkdir`, `readdir`, `exists`, and `remove` safely quote paths, including whitespace and leading dashes.
- Pass `templateId` to `instances.create()` (or `template` in native `AmberCreateOptions`) to boot a sandbox from an Amber template. Template slugs must match `/^[A-Za-z0-9_-]{1,64}$/` (1 to 64 ASCII letters, digits, dashes, and underscores, with no dot).
- Create defaults to a one-hour lease. `timeout` sets the create lease, and `extendLifetime(ms)` moves the lease's end `ms` later (a sandbox with no lease keeps none). A `timeout` or a lease over 7 days (Amber's longest lease) gives the sandbox no lease at all, so the lifetime is declared unbounded. `pause()` suspends the sandbox, keeping its memory and files, and `resume()` wakes it.
- `getById`, `list`, and `destroy` use the account's Amber site routes. `list` leaves out snapshots. Destroying a missing sandbox is a no-op.
- One client serves all calls of one provider config. The first command after `create` uses the connection that made the sandbox.
- A command or copy whose frames fit in 64 KiB goes in the body of one request, and its output comes back in the body of the answer. The connection and its session then serve the next request. A larger copy switches the connection to a frame stream, which uses the connection up. So does every stream to an Amber host from before this change: the adapter learns that from the host's first answer, and switches for that host from then on. New connections to one host wait for a slot, 24 at a time, until each is authenticated.
- Preview URLs are not exposed by this provider.

## Snapshots

`compute.snapshot.create(sandboxId)` forks the sandbox's disk into a persistent sandbox that is labelled as a snapshot. The source pauses briefly while its disk is cloned, and then keeps running. The snapshot sleeps while nobody uses it.

```typescript
const snapshot = await compute.snapshot.create(sandbox.sandboxId, { name: 'after-install' });
const restored = await compute.instances.create({ snapshotId: snapshot.id });
try {
  console.log((await restored.runCommand('ls node_modules | wc -l')).stdout);
} finally {
  await restored.destroy();
  await compute.snapshot.delete(snapshot.id);
}
```

- Each restore is a new fork of the snapshot, so one snapshot restores into many sandboxes. A snapshot outlives its source.
- Restores of one snapshot that start together go to its host in one call, of up to 32, when this client made the snapshot and its host takes such calls. The host pauses the snapshot once and copies its disk for all of them in one step.
- A restore keeps the files on disk. It does not keep running processes, and it does not keep `/tmp`, `/run`, or `/dev/shm`, which are in memory. `snapshot.capabilities` says the same.
- A snapshot has no lease. Delete it with `compute.snapshot.delete(id)` when you no longer need it. `snapshot.delete` does nothing for an ID that is not there, or for the ID of a sandbox that is not a snapshot. It never deletes a normal sandbox.
- A restore gets the one-hour default lease, or the `timeout` or `ttlSeconds` you give. It does not take the snapshot's lack of a lease.
- `metadata` becomes labels on the snapshot. Entries that are not text, or that Amber's label rules refuse, are left out. Amber allows 16 labels on a sandbox, and the adapter uses up to 4 of them.
- `compute.snapshot.list({ instanceId })` lists the snapshots of one source.
- If Amber moves a long-unused snapshot to cold storage, a restore fails with `not_ready` until the snapshot is woken.

## Volumes

A volume is a disk of your account that outlives its sandboxes. A sandbox mounts a volume when it is created, and gives the volume back when it is destroyed.

```typescript
const volume = await compute.volume.create({ name: 'cache', sizeBytes: 8 * 1024 ** 3 });
const writer = await compute.instances.create({ volumes: [{ volume, mountPath: '/data' }] });
try {
  await writer.runCommand('echo kept > /data/note');
} finally {
  await writer.destroy();
}
const reader = await compute.instances.create({ volumes: [{ volume, mountPath: '/data', readOnly: true }] });
```

- A volume holds whole GiB, from 1 through 64. The adapter rounds `sizeBytes` up to whole GiB. With no size, a volume holds 4 GiB.
- A sandbox mounts one volume at most. One sandbox writes to a volume, or many sandboxes read it with `readOnly: true`, never both. Another writer gets `volume_in_use`.
- `volume` takes the handle that `volume.create` returns, a volume ID, or a volume name. On the native client, `volumes` takes `{ id, mountPath, mode }`, with `mode` set to `rw` or `ro`.
- Volume names are not unique. If two volumes share a name, `volume.get`, `volume.delete`, and a mount by that name are refused. Pass the volume handle or ID instead.
- The site deletes the sandbox first, and that delete is final. `sandbox.destroy()` then waits for the host to give the volume back, for 5 seconds at most, or less if the client timeout is shorter. If the host is slower, the next create that mounts the volume and `compute.volume.delete()` try again for a short time.
- `compute.volume.delete()` refuses a volume that a sandbox holds. It waits up to 60 seconds for a volume that a host is still giving back.
- A fork never takes a volume. `compute.snapshot.create()` of a sandbox that holds a volume keeps the disk and leaves the volume out. A native `fork()` of that sandbox needs `detachVolumes: true`. A restore from a snapshot cannot mount a volume.

## Native fork

Amber's copy-on-write fork is also available through the native handle, as a running child. A native fork with no `ttlSeconds` keeps its parent's lease. Forks inherit their parent's network mode, user/home directory, and disk image, so `fork()` refuses `network`, `person`, and `template` options:

```typescript
import type { AmberSandbox } from '@computesdk/amber';

const native = sandbox.getInstance<AmberSandbox>();
const child = await native.fork({ name: 'branch' });
try {
  console.log((await child.exec('cat /workspace/state')).stdout);
} finally {
  await child.destroy();
}
```

`instances.create({ snapshotId: existingAmberSandboxId })` also maps to an Amber fork. Forks inherit the parent's network mode, user/home directory, and disk image, so `snapshotId` cannot be combined with `network`, `egress`, `person`, or `templateId` overrides.
