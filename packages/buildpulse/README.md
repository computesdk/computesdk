# @computesdk/buildpulse

[BuildPulse](https://buildpulse.io) provider for ComputeSDK: private Linux microVMs for AI agents, started from the same image as BuildPulse's GitHub Actions runners, so an agent runs a repository's tests the way its CI does.

## Installation

```bash
npm install @computesdk/buildpulse
```

## Setup

1. In your BuildPulse organization's settings, create an API token with the `sandbox:write` scope. Tokens start with `bp_`.
2. Set the environment variable:

```bash
export BUILDPULSE_API_KEY=bp_your_token
```

## Usage

```typescript
import { compute } from 'computesdk';
import { buildpulse } from '@computesdk/buildpulse';

compute.setConfig({
  provider: buildpulse({ apiKey: process.env.BUILDPULSE_API_KEY }),
});

// create() returns once the sandbox is ready.
const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -v && python3 --version');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/root/hello.txt', 'hi');
console.log(await sandbox.filesystem.readFile('/root/hello.txt'));

await sandbox.destroy();
```

## Configuration

```typescript
interface BuildPulseConfig {
  /** API token (bp_..., sandbox:write scope). Falls back to BUILDPULSE_API_KEY. */
  apiKey?: string;
  /** API base URL. Falls back to BUILDPULSE_API_URL, then https://platform.buildpulse.io. */
  baseUrl?: string;
  /** Region for new sandboxes. Falls back to BUILDPULSE_SANDBOX_REGION, then the organization's default, then us-west-2. */
  region?: string;
  /** create() waits until the sandbox is ready (default true). false: it answers at once with the sandbox `starting`. */
  waitForReady?: boolean;
  /** How long create() waits for ready before it deletes the sandbox and throws. Default 110 s. */
  readyTimeoutMs?: number;
}
```

Create options:

| Option | Maps to |
| --- | --- |
| `name` | the sandbox's `name` (64 characters) |
| `templateId` | `template` (`default` is the CI runner image) |
| `image` | `image`: a public container image reference (`ubuntu:24.04`, `ghcr.io/org/app:tag`) or a sandbox image id. A reference is built once per organization and region, then reused |
| `timeout` (ms) | `timeoutSeconds`: the sandbox is deleted this long after create (sent as given; BuildPulse runs a sandbox at most 24 hours continuously) |
| `metadata` | `metadata` (16 string values) |
| `envs` | applied to every command (the API takes environment per command) |
| `sizeClass` | `size` (see Sizes) |
| `size` | `size` directly: `x64-1x` to `x64-32x` |
| `regionClass` / `region` | `region` (see Regions) |
| `snapshotId` | `snapshotId`: start from a snapshot (it sets the template and size) |
| `volumes` | `[{ volume, mountPath }]`: volumes to mount, four at most (see Volumes) |

## Lifetime

A sandbox is deleted `timeout` after create. The adapter sends the `timeout` as given; BuildPulse runs a sandbox at most 24 hours continuously, so the declared maximum is 24 hours. BuildPulse cannot lengthen the lifetime, so `extendLifetime` is not available. Pausing stops billing and a paused sandbox is kept (see Pause and resume).

## Sizes

`x64-Nx` is N vCPUs with 2 GiB memory each. The default is `x64-2x` (2 vCPU / 4 GiB).

| `sizeClass` | BuildPulse size |
| --- | --- |
| `xs` (1 vCPU / 1 GiB) | `x64-1x` (1 vCPU / 2 GiB) |
| `sm` | `x64-1x` |
| `md` | `x64-2x` |
| `lg` | `x64-4x` |
| `xl` | `x64-8x` |
| `2xl` | `x64-16x` |
| `3xl` | `x64-32x` |

`x64-2x` starts from warm capacity. Larger sizes start a host of their type on demand, so the first one can take longer. A snapshot fixes its size, so `sizeClass` with `snapshotId` is `unsupported`.

## Regions

`us-west-2` (the default), `us-east-1` and `eu-central-1`. Set `region` on create or in the config, or `BUILDPULSE_SANDBOX_REGION`; `regionClass` maps `us-west`, `us-east` and `eu-central` to them. A sandbox started from a snapshot runs in the snapshot's region.

A region with its own API entry (us-east-1) serves its sandboxes in-region: the provider sends a us-east-1 sandbox's calls, and creates that name us-east-1, to the entry the API lists for it (`GET /api/v1/sandboxes/regions`, `apiUrl`), so a client near the region skips a cross-country round trip. The entries are read once per process, only when such a region comes up; if the entry does not answer, calls that are safe to repeat go to the main API. `BUILDPULSE_REGION_ROUTING=off` turns it off.

## Pause and resume

```typescript
await sandbox.pause();   // memory and disk kept, billing stops; returns once paused (about 30 s)
await sandbox.resume();  // returns once it is running again, processes and all
```

## Behaviour

- `create()` returns once the sandbox is ready: usually under a second, longer when a host has to start (the wait then counts against `create()`, not your first command). A sandbox that fails while starting, or is not ready within `readyTimeoutMs` (110 s by default, under ComputeSDK's usual 120 s create timeout), is deleted and `create()` throws, so a caller that gives up never leaves one running. `waitForReady: false` returns at once with the sandbox `starting`.
- `create()` retries a `503` (no free capacity yet) and a `429` (over the organization's create rate) for up to 3 minutes, waiting for `Retry-After` plus jitter, with the same `Idempotency-Key`, so a retry never makes a second sandbox. Any other call answered `429` is retried the same way for up to a minute.
- `runCommand()` runs with `bash -lc` as root. The API holds a command sent to a starting sandbox until it is ready. A command still running after 45 seconds is polled until it finishes, up to its `timeout` (default 300 s, at most 600 s). stdout and stderr are each capped at 128 KB.
- `readFile` / `writeFile` go through the API's files endpoint, up to 100 MB a file (the API's limit; larger files are refused). `mkdir`, `readdir`, `exists` and `remove` run commands.

## Port URLs

`getUrl({ port })` returns an HTTPS URL that proxies to the port inside the sandbox, for HTTP and WebSocket.

```typescript
await sandbox.runCommand('nohup python3 -m http.server 3000 >/tmp/http.log 2>&1 &');

const url = await sandbox.getUrl({ port: 3000 });            // signed: https://3000-<id>.../?bp_preview=<token>
const pub = await sandbox.getUrl({ port: 3000, public: true }); // no token: anyone with the URL can open it
const ws = await sandbox.getUrl({ port: 3000, protocol: 'wss' });
```

- The default is a signed URL. Its token rides in `?bp_preview=`, so the URL opens as is: a browser gets a cookie and a redirect that drops the token from the address bar, and a program can keep the query parameter or send the token as the `X-BP-Preview-Token` header. Without the token the URL answers `401`.
- `public: true` makes the port reachable by anyone with the URL, with no token.
- A URL lasts 24 hours. The same sandbox handle returns the same signed URL again while at least an hour of it is left; the API allows 50 live URLs per sandbox.
- `newToken: true` makes a new signed URL and revokes the port's earlier signed URLs, so links handed out before stop working within about 2 seconds.
- Through the URL a paused sandbox answers `503` and a port with nothing listening `502`. The sandbox's egress policy does not apply to preview traffic.

## Snapshots

```typescript
const provider = buildpulse({});
const sandbox = await provider.instances.create();
await sandbox.runCommand('cd /root && git clone https://github.com/org/app && cd app && npm ci');

const snapshot = await provider.snapshot.create(sandbox.instanceId, { name: 'deps' });
await provider.snapshot.waitUntilReady(snapshot.id); // create waits 45 s; this covers the rest

const fork = await provider.instances.create({ snapshotId: snapshot.id });
```

- A snapshot keeps the root disk and memory: a sandbox started from it resumes its running processes, in about half a second on a host that has it. The source pauses about 30 seconds while its memory is written, then carries on.
- `scope: 'disk'` keeps the disk alone (`memory: false`): files and installed packages are kept, processes are not, and sandboxes boot fresh from it in 1 to 2 seconds. The source pauses about 1 second.
- One snapshot can start many sandboxes. Deleting the source sandbox keeps its snapshots, and deleting a snapshot leaves sandboxes started from it running.
- `create()` waits up to 45 seconds for the snapshot to be ready; `metadata.state` says `creating` if it is not, and `waitUntilReady()` waits for the rest. A create from a snapshot that is still being made is retried until it is ready.
- `list({ instanceId })` lists one source sandbox's snapshots. A snapshot is deleted 30 days after it is made unless you delete it first.
- Limits per organization: 10 snapshots, 20 GiB in all, 8 GiB each.

## Volumes

A volume is a disk that outlives its sandbox. Mount it when you create a sandbox, and what the sandbox writes under the mount path is there for the next sandbox that mounts the same volume.

```typescript
const provider = buildpulse({});
const volume = await provider.volume.create({ name: 'deps-cache' }); // 10 GiB

const first = await provider.instances.create({ volumes: [{ volume, mountPath: '/data' }] });
await first.runCommand('echo hello > /data/note.txt');
await first.destroy();

const second = await provider.instances.create({ volumes: [{ volume, mountPath: '/data' }] });
console.log((await second.runCommand('cat /data/note.txt')).stdout); // hello
await second.destroy();

await provider.volume.delete(volume.id);
```

- `volume.create({ name, sizeBytes })` makes an empty volume. `sizeBytes` is rounded up to whole GiB (`sizeGb` is taken as is): 1 to 20 GiB, 10 when you give no size. A name is 1 to 64 characters of letters, digits, `.`, `_` and `-`.
- `volume.get(idOrName)` returns the volume, or `null` when there is none. `volume.list()` lists your organization's volumes and `volume.delete(idOrName)` deletes one.
- `volumes: [{ volume, mountPath }]` on create mounts up to four volumes. `volume` is a handle from `volume.create` / `volume.get`, or a volume id or name. `create()` returns once the volumes are mounted.
- A volume is an ext4 disk, mounted read-write on one sandbox at a time. `readOnly: true` throws. A `create()` that names a volume another sandbox still holds is retried for up to 3 minutes, then throws.
- A volume is mounted at create only: `attachVolume` and `detachVolume` on a running sandbox are not supported.
- A volume lives in one region and only sandboxes of that region can mount it. `volume.create` takes a `region`; without one the volume goes where this provider creates its sandboxes. A sandbox created with a volume handle or id runs in the volume's region. A volume given by name is looked up in the region the sandbox is created in.
- Data is saved when the sandbox is paused or deleted, and every 5 minutes while it runs. A volume cannot be deleted while a sandbox holds it. Right after its sandbox is deleted the data is still being saved for a few seconds: `volume.delete` and a `create()` that mounts the volume both wait for that.
- A sandbox with volumes starts from a `scope: 'disk'` snapshot, not from one that keeps memory.

## Limitations

- No streaming output: `runCommand` returns when the command finishes.
- Default limits per organization: 10 sandboxes running at once and 30 creates a minute. Ask BuildPulse for more.
- Files over 100 MB cannot go through `readFile` / `writeFile`; fetch them from inside the sandbox instead.
