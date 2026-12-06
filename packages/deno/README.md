# @computesdk/deno

Deno Deploy provider for ComputeSDK - run shell commands, read and write files,
and publish ports in Linux microVM sandboxes from Node or Deno.

## Installation

```bash
npm install @computesdk/deno
```

## Setup

1. Create an access token at [dash.deno.com/account#access-tokens](https://dash.deno.com/account#access-tokens)
2. Set it in the environment:

```bash
export DENO_DEPLOY_TOKEN=ddo_your_token
```

An organization token (`ddo_...`) works alone. A personal token (`ddp_...`)
also needs the organization slug:

```bash
export DENO_DEPLOY_ORG=your-org-slug
```

## Quick Start

```typescript
import { compute } from 'computesdk';
import { deno } from '@computesdk/deno';

compute.setConfig({ provider: deno({ region: 'ams' }) });

const sandbox = await compute.instances.create({ envs: { NODE_ENV: 'production' } });

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.destroy();
```

Or call the provider factory directly:

```typescript
import { deno } from '@computesdk/deno';

const provider = deno({ token: process.env.DENO_DEPLOY_TOKEN });
const sandbox = await provider.instances.create();
```

## Configuration

```typescript
interface DenoConfig {
  /** Deno Deploy access token - falls back to DENO_DEPLOY_TOKEN */
  token?: string;
  /** Organization slug for a personal token - falls back to DENO_DEPLOY_ORG */
  org?: string;
  /** Region: 'ord' (Chicago, default) or 'ams' (Amsterdam) */
  region?: 'ord' | 'ams';
  /** Execution timeout in milliseconds */
  timeout?: number;
}
```

## Features

- **Commands** - `runCommand` runs through `bash -lc`; stdout and stderr stream while the command runs
- **Filesystem** - native file API for reading, writing, listing and removing files
- **Ports** - `getUrl({ port })` publishes a public HTTPS URL (and a `wss://` form)
- **Environment** - `create({ envs })` starts the sandbox with variables
- **Snapshots as roots** - `create({ snapshotId })` boots from a bootable snapshot or volume
- **Volumes** - mount volumes with `create({ volumes: { "/data": "volume-slug" } })`

## Create Options

| Option | Effect |
|---|---|
| `envs` | Environment variables the sandbox starts with |
| `snapshotId` / `templateId` | Bootable snapshot or volume used as the root filesystem |
| `labels`, `name` | Up to five labels on the sandbox |
| `memory` | Memory size, e.g. `'1GiB'` (default `1280MiB`) |
| `volumes` | Mounted volumes, keyed by mount path |
| `allowNet` | Restrict outbound hosts |

## Sandbox Management

```typescript
// List every sandbox in the organization (connects to each one)
const sandboxes = await provider.instances.list();

// Reconnect by id
const existing = await provider.instances.getById('sbx-123');

// Destroy
await sandbox.destroy();
```

## Notes

- `list()` connects to each sandbox because Deno Deploy's list endpoint returns
  metadata only, so it costs one connection per sandbox.
- Sandboxes default to Deno Deploy's `session` timeout and are destroyed when the
  creating client disconnects.
- `@deno/sandbox` does not support Bun (it needs Node's WebSocket `upgrade` event).
- Directory entries report names and types only; `readdir` does not include sizes.

## Support

- [Deno Deploy sandbox docs](https://docs.deno.com/deploy/sandbox/)
- [ComputeSDK Issues](https://github.com/computesdk/computesdk/issues)

## License

MIT
