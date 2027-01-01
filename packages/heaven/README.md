# @computesdk/heaven

[Heaven](https://heaven.dev) runs Linux sandboxes. Install the provider and set `HEAVEN_API_KEY` to a [project key](https://heaven.dev/docs/keys). Keys beginning with `hprj_` select the Sandboxes API automatically. Each key selects one project.

```bash
npm install @computesdk/heaven
```

## Project sandboxes

Give the key `create`, `status`, `exec`, `result`, `cancel` and `destroy` for this example. Use `logs` for streaming and `files` for file transfers.

```typescript
import { heaven } from '@computesdk/heaven';

const compute = heaven({ apiKey: process.env.HEAVEN_API_KEY });
const box = await compute.instances.create({ size: 'medium', timeout: 60_000 });
try {
  const result = await box.runCommand('uname -s');
  console.log(result.stdout, result.exitCode);
} finally {
  await box.destroy();
}
```

For local use after `hvn auth login` and `hvn project use`, pass `heaven({ api: 'sandboxes' })` with no key or domain. Set `api: 'sandboxes'` explicitly for a typed project handle. `getInstance()` returns the native Heaven SDK sandbox. Both `instances` and `sandbox` use the same provider.

- `create()` waits until the sandbox is running. Set `createTimeoutMs` on the provider to change the five-minute readiness wait. If that wait expires, the provider tries to cancel the queued ticket or delete the accepted sandbox.
- `timeout` on create sets the running lifetime in milliseconds, rounded up to whole seconds. Omit it for the project's default. Available credit must cover the requested lifetime.
- Choose `small`, `medium` (default) or `large`, or use the corresponding `sizeClass` of `md`, `lg` or `xl`. A named `snapshotId` keeps the saved size. Use `templateId` to start from an existing project template.
- Use the returned instance ID to reconnect or delete. `pause()` saves memory and `resume()` restores it. Preview URLs are private unless you explicitly request public access.
- Heaven combines the two output streams. Read `stdout` or supply `onStdout`, and check `exitCode`. Check that the image contains your tools before timing a workload. For example, `node -v` requires Node.js on the guest.

## Legacy Computers

This section applies to pool credentials. Use a project key and the example above for new sandboxes.

Legacy pools share a block of vCPUs, memory and storage among Computers. Use your existing pool credentials with the Computers API.

```bash
HEAVEN_API_KEY=your_heaven_api_key
# Needed when the key reaches more than one pool
HEAVEN_POOL=your_pool_name
```

A key limited to some commands needs `create`, `delete`, `view` and `exec`. Pause and resume also need `pause`, `resume` and `operation view`. Snapshots need `snapshot create`, `snapshot view`, `snapshot delete` and `operation view`. Templates need those and `template view`, `stop` and `tag`.

### Create a Computer

```typescript
import { heaven } from '@computesdk/heaven';

const compute = heaven({
  api: 'computers',
  apiKey: process.env.HEAVEN_API_KEY,
  pool: process.env.HEAVEN_POOL,
});

// Create a Computer
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/home/heaven/hello.py', 'print("Hello from Heaven!")');
console.log((await sandbox.runCommand('python3 hello.py')).stdout);

// Clean up
await sandbox.destroy();
```

### Computer configuration

```typescript
interface HeavenConfig {
  api?: 'computers';
  /** API key - if not provided, will use the HEAVEN_API_KEY env var */
  apiKey?: string;
  /** Pool new Computers are created in (HEAVEN_POOL); needed when the key reaches several */
  pool?: string;
  /** Organization, for a sign-in that belongs to several (HEAVEN_ORGANIZATION); an API key has one */
  organization?: string;
  /** Heaven's domain (HEAVEN_DOMAIN; default heaven.dev) */
  domain?: string;
  /** How long create waits for a Computer to be running, in ms (default 300000) */
  createTimeoutMs?: number;
}
```

`create()` also takes `name`, `image` (any `linux/amd64` container image), `templateId` (a template of yours or one of Heaven's), `snapshotId` (a snapshot to start from), `pool`, `tags`, `setupScript` (run once, on first boot, as the login user), and a size: `sizeClass`, or `cpu` (vCPUs), `memoryMiB` and `diskGiB`. It refuses the CPU and memory fields of other providers. It also refuses `envs`, because Heaven keeps no environment for a Computer: pass `env` to `runCommand`.

A Computer's ID is its name. Names are unique across Heaven and become the Computer's address, `https://<name>.heaven.dev`. Without `name`, the provider generates one.

### Computer sizes

A Computer without a size shares all of its pool's vCPUs and memory with the pool's other Computers. `sizeClass` gives it a size of its own, which cannot exceed the pool's.

| `sizeClass` | Shape |
| --- | --- |
| `xs` | 1 vCPU / 1024 MiB |
| `sm` | 1 vCPU / 2048 MiB |
| `md` | 2 vCPU / 4096 MiB |
| `lg` | 4 vCPU / 8192 MiB |
| `xl` | 8 vCPU / 16384 MiB |
| `2xl` | 16 vCPU / 32768 MiB |
| `3xl` | 32 vCPU / 65536 MiB |

### Computer features

- **Commands** - `runCommand` runs in the login shell, as `ssh <name>@heaven.dev <command>` does, and takes `cwd`, `env`, `timeout` and `background`. A command may run for an hour and its output has no limit. A command stopped by its timeout reports exit code 124, and everything it started is stopped with it.
- **Live output** - with `onStdout`/`onStderr`, output arrives from Heaven's streamed exec as the command writes it.
- **Processes** - `startProcess` uses ComputeSDK's shell process runtime.
- **Filesystem** - files are read and written through Heaven's upload and download, whole at any size. Directory operations run as shell commands.
- **Ports** - `getUrl({ port })` returns `https://<name>.heaven.dev:<port>` for ports 3000 to 9999. These are private: they answer people with access to the Computer, signed in to Heaven or sending a [site token](https://heaven.dev/docs/websites#site-tokens). `getUrl({ port, public: true })` points the Computer's one public website, `https://<name>.heaven.dev`, at the port and opens it to everyone. That call needs an API key that is not limited to a list of commands.
- **Pause and resume** - `pause()` keeps the Computer's memory and processes, and `resume()` continues where it was.
- **Snapshots** - `snapshot.create(id)` saves a Computer's whole disk in under a second while it keeps running. `create({ snapshotId })` starts a new Computer from it in about 2 seconds, with a disk of its own, and one snapshot starts any number of them. With `scope: 'full'` the snapshot also holds the CPU and memory, so a Computer created from it continues the processes that were running; that Computer takes longer to start.
- **Templates** - `template.create({ name, instanceId })` makes a template from a Computer you have set up, and `template.create({ name, image })` makes one from any `linux/amd64` container image. `create({ templateId })` then starts a Computer from it in about 2 seconds, with a disk of its own. The Computer the template was made from can be destroyed. `template.list()` returns your templates and Heaven's ready-made images, and `template.delete(id)` deletes one of yours.

```typescript
// Set one Computer up, keep it as a template, and start others from it
await sandbox.runCommand('sudo npm install -g typescript');
const template = await compute.template.create({ name: 'node-tools', instanceId: sandbox.instanceId });
await sandbox.destroy();
const worker = await compute.instances.create({ templateId: template.id });

// Or save one Computer as it is now and start a copy
const snapshot = await compute.snapshot.create(worker.instanceId);
const copy = await compute.instances.create({ snapshotId: snapshot.id });
```

### Computer limits

- **Creates at once** - a pool creates 10 Computers at once for each unit of its plan (10 on the smallest block, up to 160). For simultaneous creates with generated names in a selected pool, the provider sends up to ten matching requests together. Each Computer has its own result and is returned once it is running. The provider can return a Computer as soon as Heaven confirms it is running in the create stream. It also checks the list of Computers in case the stream ends early. If the group cannot fit, the provider tries the Computers individually and waits for room as needed.
- **Commands at once** - Heaven runs 512 commands and file transfers at once for one account, across all its Computers. The provider queues the rest and starts each as one ends.
- **Lifetime** - a Computer runs until it is destroyed. There is no idle timeout, and `timeout` on create is not used. Heaven Computers close at 00:00 UTC on December 24, 2026, when every Computer is deleted, so `instances.lifetime` declares `unknown`.
- **Snapshots** - a snapshot is kept with its Computer, so its ID is `<computer>/<name>`, and destroying the Computer deletes it. Computers already created from it keep their disks. Heaven deletes a snapshot after 7 days unless `expires` on `snapshot.create` says otherwise (`30d`, up to `365d`, or `never`). A Computer created from a snapshot goes in a pool on the same server as the snapshot and takes the snapshot's image, so `image`, `setupScript` and `tags` cannot be passed with `snapshotId`. It has everything that was on the disk, credentials included.
- **Templates** - a template of yours is kept as a stopped Computer and a snapshot of it that never expires. Its ID is `<computer>/template`, and it counts in the pool's storage. It lasts as long as its pool: deleting the pool deletes it, and Computers already created from it keep their disks. Like a snapshot, it starts Computers with its image and everything on its disk, in pools on the same server, without `image`, `setupScript` or `tags`. `template.list()` lists it and `instances.list()` leaves it out.
- **Region** - Computers run in one region, Montreal, Canada. `regionClass` names US areas, so with `regionMode: 'only'` a create fails before it starts.

### Pool billing

You pay for the block, by the hour or the month, not for each Computer. Destroying a Computer frees its memory and storage for the pool's other Computers. See [pricing](https://heaven.dev/pricing).

## License

MIT
