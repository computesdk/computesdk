# @computesdk/devsky

Devsky provider for ComputeSDK: Debian 13 Firecracker microVMs in Paris, controlled through the Devsky Agent HTTP
API.

## Installation

```bash
npm install @computesdk/devsky
```

## Setup

Create a Devsky Agent API key (`dv_sk_...`) with `vm:read` and `vm:write` scopes at
[dvsky.cloud/docs](https://devsky.cloud/docs), then export it:

```bash
export DEVSKY_API_KEY=dv_sk_your_key
```

The key is shown once and lasts 30 days by default (90 days maximum); create a replacement with `POST /api/agent/keys`
before it expires.

## Quick Start

```typescript
import { devsky } from '@computesdk/devsky';

const compute = devsky({ apiKey: process.env.DEVSKY_API_KEY });
const sandbox = await compute.instances.create({ sizeClass: 'lg' }); // 4 vCPU / 8 GiB / 30 GB

const result = await sandbox.runCommand('uname -a');
console.log(result.stdout);

await sandbox.destroy();
```

## Sizes

Devsky runs four fixed Debian 13 VM sizes in Paris:

| ComputeSDK `sizeClass` | Devsky `size` | vCPU | RAM | Disk |
| --- | --- | ---: | ---: | ---: |
| `lg` | `small` | 4 | 8 GiB | 30 GB |
| `xl` | `medium` | 8 | 16 GiB | 60 GB |
| `2xl` | `big` | 16 | 32 GiB | 120 GB |
| `3xl` | `huge` | 32 | 64 GiB | 240 GB |

`xs`, `sm` and `md` are `unsupported`; Devsky has no smaller shapes. The API also accepts the short aliases `s`, `m`,
`l` and `xl` as native `size` values. Combining native `size` with `sizeClass` is a conflict. Snapshots, templates and
custom images are not exposed through the Agent API, so `snapshotId`, `templateId` and `image` are refused.

## Options

- `sizeClass`: standard size mapped as above.
- `size`: native Devsky size (`'s' | 'm' | 'l' | 'xl' | 'small' | 'medium' | 'big' | 'huge'`).
- `envs`: passed as the VM's `env` at create and applied to every command.
- `egress`: `'open'`, `'locked'` or `'strict'`; the provider config can set the default.
- `setupScript`: passed as `setup_script` to run during VM startup.
- `idempotencyKey`: sent as the `Idempotency-Key` header (24-hour replay window).

## Configuration

| Option | Environment variable | Default |
| --- | --- | --- |
| `apiKey` | `DEVSKY_API_KEY` | required |
| `baseUrl` | `DEVSKY_BASE_URL` | `https://devsky.cloud/api/agent` |
| `size` | | API default |
| `egress` | | API default (`open`) |

## Commands and filesystem

- `runCommand` posts to `/sandboxes/{name}/exec`. The Agent API stops commands after 300 seconds and caps output at
  256 KiB (`commandLimit: { maxMs: 300000 }`). It returns one combined output stream, so `stderr` is empty unless the
  output was truncated. Commands are capped at 7,800 characters; upload a script for longer commands.
- `cwd`, `env`, `background` and shorter `timeout` options are wrapped into the shell command. A longer timeout is
  still capped by the API at 300 seconds.
- `filesystem.writeFile` maps to the JSON upload endpoint (`POST /sandboxes/{name}/files`), which accepts up to 16 MiB
  decoded per request. Create parent directories first when needed. Other filesystem operations run shell commands
  through `runCommand`, so `readFile` shares the 256 KiB command output cap and fails with an error instead of returning
  a partial file above it.

## Limits

- VMs run until stopped or deleted (`lifetime: { unbounded: true }`). The Agent API has no pause, resume or snapshot
  operations; snapshots are CLI-only.
- No port preview URLs are exposed through the Agent API (`getUrl` throws); use SSH or the terminal link returned in
  `getInfo().metadata.terminal`.
- Billing is in prepaid 30-minute blocks from a monthly subscription; unused credit does not roll over. See
  [Devsky pricing](https://devsky.cloud/pricing).
