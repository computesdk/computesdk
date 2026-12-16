# @computesdk/platinum

[Platinum](https://www.platinum.dev) provider for ComputeSDK - microVM sandboxes created through the [`@platinum-dev/sdk`](https://www.npmjs.com/package/@platinum-dev/sdk) client, with CPU and memory chosen per create.

## Installation & Setup

```bash
npm install @computesdk/platinum
```

Create an API key in the [Platinum dashboard](https://platinum.dev/dashboard#apikeys) (or with `pt login`) and add it to a `.env` file:

```bash
PLATINUM_API_KEY=your_platinum_api_key
```

`PT_TOKEN`, the variable the Platinum SDK and CLI read, is accepted as a fallback.

## Usage

```typescript
import { platinum } from '@computesdk/platinum';

const compute = platinum({ apiKey: process.env.PLATINUM_API_KEY });

// Boots Platinum's default template (`pt-base`) unless you name one
const sandbox = await compute.instances.create({ templateId: 'csdk-node22', sizeClass: 'md' });

const result = await sandbox.runCommand('node -v');
console.log(result.stdout, result.exitCode);

await sandbox.destroy();
```

## Configuration

```typescript
interface PlatinumConfig {
  /** Platinum API key - if not provided, will fallback to PLATINUM_API_KEY, then PT_TOKEN */
  apiKey?: string;
  /** API base URL - defaults to PLATINUM_API_URL / PT_API_URL, then https://api.platinum.dev */
  apiUrl?: string;
  /** Template to boot when a create names neither `templateId` nor `image` */
  template?: string;
  /** How long create waits for the sandbox to reach `running`, in ms (default 60000; 120000 from a snapshot) */
  timeout?: number;
  /** The type of a volume `volume.create` makes when its options name none (default 'block') */
  volumeType?: 'block' | 'sharedfs';
}
```

With the hosted API (`https://api.platinum.dev`), calls about a sandbox go straight to its own region's API host. With any other `apiUrl` (a self-hosted or non-production deployment), every call goes to that `apiUrl`, so its key is never sent anywhere else. The SDK's `PLATINUM_REGIONAL_ROUTING=0` and `PLATINUM_REGIONAL_CREATES=0` can still turn its regional routing, or its routing of creates, off for the hosted API: calls then go through the default host, which forwards them.

## Create Options

| Option | Maps to | Notes |
|---|---|---|
| `templateId` | `template` | Template name or `tpl_…` id. Falls back to `config.template`, then Platinum's `pt-base`. |
| `image` | `image.base_image` | Inline image, built in your org on first use and cached after. Pin a tag (`node:22-slim`). |
| `sizeClass` | `cpu`, `ram_mb` | `sm` 1/2048, `md` 2/4096, `lg` 4/8192, `xl` 8/16384 (vCPU/MiB). Works with any template. `xs` and `2xl` are `unknown`. |
| `envs` | `env` | Environment variables set at boot. |
| `name`, `metadata` | `name`, `metadata` | `name` must be unique among the org's live sandboxes. |
| `timeout` | `ttl_seconds` | Hard lifetime: the sandbox is **deleted** this long after create, in whole seconds rounded up, and at least 60 s. A timeout over 24 h, Platinum's longest lifetime, is sent as is, and Platinum rejects it. Without `timeout` a sandbox has no lifetime. |
| `volumes` | `volumes` | `[{ volume, mountPath, readOnly? }]`; `volume` is what `compute.volume.create()` returned, or a volume id or name. |
| `snapshotId` | `POST /v1/sandboxes/from-snapshot` | A new sandbox from a snapshot. Takes `name` and `timeout` (set before it boots); it boots the snapshot's disk at its source's size, so template, image, envs, metadata, volumes, size and placement options are refused. A sandbox that does not come up is deleted. |
| Platinum's own fields (`cpu`, `ram_mb`, `disk_gb`, `region`, `network`, `auto_stop_minutes`, ...) | same | Sent as given: see [Platinum create options](#platinum-create-options). |

Create resolves once the sandbox is `running`. `config.timeout` is how long create waits for that; the create option `timeout` is the sandbox's lifetime.

## Platinum create options

Any create option that is not one of ComputeSDK's own goes to `POST /v1/sandboxes` as it is, after the mapped fields, so every Platinum create field works without an adapter release:

```typescript
await compute.sandbox.create({
  templateId: 'csdk-node22',
  cpu: 2, ram_mb: 4096, disk_gb: 20,
  network: { denyOut: ['0.0.0.0/0'] },
  auto_stop_minutes: 30,
});
```

ComputeSDK's own options (`timeout`, `envs`, `name`, `metadata`, `templateId`, `image`, `snapshotId`, `volumes`, `sizeClass`, `runtime`, `namespace`, `directory`, `signal`, other providers' resource names, ...) are mapped or ignored, never sent as they are; ComputeSDK's `runtime` is the language, not Platinum's execution backend. A Platinum option given as well wins over the mapped one, e.g. `ttl_seconds` over `timeout`. A create from a snapshot takes only `ttl_seconds` and `auto_resume` of these and refuses the rest.

## Node.js template

`pt-base` does not include Node.js. Build a template from a pinned Node image once per organization and pass its name as `templateId`:

```typescript
const template = await compute.template.create({ name: 'csdk-node22', image: 'node:22-slim', default_ram_mb: 1024 });
```

```bash
pt template build csdk-node22 --image node:22-slim --entrypoint none --cpu 1 --ram 1024 --wait
```

`template.create` builds from the image (`POST /v1/templates/from-image`) and returns once the build is `ready`, or throws with the build log when it fails. It runs nothing at boot (`entrypoint: 'none'`) unless you pass an `entrypoint`; other build fields (`version`, `default_cpu`, `default_disk_gb`, `size_mb`, ...) go to the API as given. `template.list()` includes the global templates such as `pt-base`, and `template.delete(id)` takes a template id.

Platinum enforces template minimums on `cpu` and `ram_mb`, so keep the template's defaults at or below the smallest size you request.

## Features

- **Commands** run through Platinum's exec API, with `cwd`, `env`, `timeout` and background commands. Without `timeout` a command gets 30 s; one exec is capped at 85 s, so longer work belongs in a background command.
- **Filesystem** uses Platinum's files API. A write is one request, or for a big file the SDK's parts, joined in the sandbox. A file over 16 MiB is read in parallel 16 MiB ranges, and read again if it changes meanwhile. Content round-trips exactly, a leading byte-order mark included.
- **Snapshots** (`compute.snapshot`) are disk-only snapshots of the root filesystem: no memory or processes, and `/tmp`, a tmpfs, is not captured (it comes back empty). `create` returns once the snapshot can be restored. The source keeps running, and one snapshot restores into any number of sandboxes with `create({ snapshotId })`. `list()` walks the organization's live sandboxes (`list({ instanceId })` reads one).
- **Volumes** (`compute.volume`) create, get, list and delete Platinum volumes, which create-time `volumes` mount. `delete` waits while a just-destroyed sandbox releases the volume, and fails at once while a sandbox that still exists holds it.
  - `create` makes a `block` volume unless its options or `volumeType` name `sharedfs`. On a block volume each mount is its own copy, at disk speed; changes move between mounts as commits, which a mount makes in the background. A `sharedfs` volume is one live file system: every mount sees each write, and locks hold across sandboxes, at network file-system speed. Pick `sharedfs` when sandboxes work on the same files at the same time.
  - Platinum's own `type`, `syncMode`, `retention` and `source` go to the create as given. `sizeBytes` is ignored: a Platinum volume has no fixed size.
  - A `sharedfs` create where no host serves shared volumes is refused (503 `sharedfs_unavailable`) after the SDK's retries; leave the type out to get a block volume.
  - A create that mounts a volume a just-destroyed sandbox is still saving to (409 `volume_flushing`) is sent again for up to 60 s.
- **Pause/resume** are Platinum's stop and start: memory, processes and disk are kept, and resume continues them. Each returns once the sandbox is `stopped` / `running`. Only a running sandbox can be paused.
- **Lifetime**: `compute.sandbox.lifetime` is `{ maxMs: 86400000, extendable: true }`. `instance.extendLifetime(ms)` keeps a sandbox alive at least `ms` more from now; it never shortens a lifetime or gives one to a sandbox that has none.
- **`getUrl()`** exposes the port and returns its preview URL. The URL carries its access token.
- **`list()`** returns the organization's sandboxes that are not deleted.

## Limitations

- A snapshot is deleted with its sandbox unless the account has durable snapshots enabled. Restoring after the source sandbox is deleted needs durable snapshots.
- Snapshot `list()` cannot see durable snapshots whose sandbox is deleted; delete those by id.
- A sandbox from a snapshot carries none of the source's volume mounts.
- A pause saves memory unless the host cannot. Then the sandbox keeps only its disk, and `pause()` throws to say so: resume would cold-boot it.
- Without a `timeout`, a Platinum sandbox has no fixed lifetime and `getInfo().timeout` is `0`. It keeps running until destroyed or stopped by its lifecycle timers.
- Per-sandbox and per-organization CPU/RAM caps depend on the organization's tier. A create over a cap is refused.
