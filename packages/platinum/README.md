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
  /** How long create waits for the sandbox to reach `running`, in ms (default 60000) */
  timeout?: number;
}
```

## Create Options

| Option | Maps to | Notes |
|---|---|---|
| `templateId` | `template` | Template name or `tpl_…` id. Falls back to `config.template`, then Platinum's `pt-base`. |
| `image` | `image.base_image` | Inline image, built in your org on first use and cached after. Pin a tag (`node:22-slim`). |
| `sizeClass` | `cpu`, `ram_mb` | `sm` 1/2048, `md` 2/4096, `lg` 4/8192, `xl` 8/16384 (vCPU/MiB). Works with any template. `xs` and `2xl` are `unknown`. |
| `envs` | `env` | Environment variables set at boot. |
| `name`, `metadata` | `name`, `metadata` | `name` must be unique among the org's live sandboxes. |
| `timeout` | `ttl_seconds` | Hard lifetime: the sandbox is deleted this long after create, plus a quarter (at most 2 h) of slack, at least 60 s. A timeout whose lifetime would pass 24 h, Platinum's longest, sets none. |
| `volumes` | `volumes` | `[{ volume, mountPath, readOnly? }]`; `volume` is what `compute.volume.create()` returned, or a volume id or name. |
| `snapshotId` | `POST /v1/sandboxes/from-snapshot` | A new sandbox from a snapshot. Takes `name` and `timeout`; it boots the snapshot's disk at its source's size, so template, image, envs, metadata, volumes, size and placement options are refused. |
| `cpu`, `ram_mb`, `disk_gb`, `region`, `pool`, `pool_fallback`, `auto_stop_minutes`, `auto_archive_days`, `auto_delete_days`, `backup_interval_min` | same | Passed through to `POST /v1/sandboxes`. |

Create resolves once the sandbox is `running`. `config.timeout` is how long create waits for that; the create option `timeout` is the sandbox's lifetime.

## Node.js template

`pt-base` does not include Node.js. Build a template from a pinned Node image once per organization and pass its name as `templateId`:

```bash
pt template build csdk-node22 --image node:22-slim --entrypoint none --cpu 1 --ram 1024 --wait
```

Platinum enforces template minimums on `cpu` and `ram_mb`, so keep the template's defaults at or below the smallest size you request.

## Features

- **Commands** run through Platinum's exec API, with `cwd`, `env`, `timeout` and background commands. A single exec is capped at 85 s; longer work belongs in a background command.
- **Filesystem** uses Platinum's files API: one request per small file. A file over 32 MiB is written in 16 MiB parts, 8 at a time, joined in the sandbox by one command, and a file over 16 MiB is read in parallel 16 MiB ranges.
- **Snapshots** (`compute.snapshot`) are disk snapshots of the root filesystem: no memory, and `/tmp` (tmpfs) comes back empty. The source keeps running, and one snapshot restores into any number of sandboxes with `create({ snapshotId })`. `list()` walks the organization's live sandboxes (`list({ instanceId })` reads one).
- **Volumes** (`compute.volume`) create, get, list and delete Platinum volumes, which create-time `volumes` mount. `delete` waits while a just-destroyed sandbox still holds the volume.
- **Pause/resume** are Platinum's stop and start: memory, processes and disk are kept, and resume continues them. Each returns once the sandbox is `stopped` / `running`.
- **Regional sandboxes**: after create (or `getById`), every call about a sandbox goes to its own region's API host (`api_url`), not through the default host.
- **`getUrl()`** exposes the port and returns its preview URL. The URL carries its access token.
- **`list()`** returns the organization's sandboxes that are not deleted.

## Limitations

- A snapshot is deleted with its sandbox unless durable snapshots are on for the organization, so restoring after the source is destroyed needs them.
- Snapshot `list()` cannot see durable snapshots whose sandbox is deleted; delete those by id.
- A sandbox from a snapshot carries none of the source's volume mounts.
- A pause saves memory unless the host cannot; then the sandbox keeps only its disk and cold-boots on resume (`memory_saved: false` on the sandbox).
- Without a `timeout`, a Platinum sandbox has no fixed lifetime and `getInfo().timeout` is `0`. It keeps running until destroyed or stopped by its lifecycle timers.
- Per-sandbox and per-organization CPU/RAM caps depend on the organization's tier. A create over a cap is refused.
