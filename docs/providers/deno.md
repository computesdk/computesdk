---
description: >-
  Deno Deploy provider for ComputeSDK - Linux microVM sandboxes with shell
  commands, a native file API, public HTTP URLs and configurable regions.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
---

# Deno Deploy

[Deno Deploy sandboxes](https://docs.deno.com/deploy/sandbox/) are Linux microVMs
you drive from Node or Deno with Deno's own SDK, `@deno/sandbox`.

## Installation & Setup

```bash
npm install @computesdk/deno
```

Create a Deno Deploy access token at
[dash.deno.com/account#access-tokens](https://dash.deno.com/account#access-tokens):

```bash
export DENO_DEPLOY_TOKEN=ddo_your_token
# Only needed for a personal token (ddp_...):
export DENO_DEPLOY_ORG=your-org-slug
```

An organization token (`ddo_...`) works on its own. A personal token (`ddp_...`)
must be paired with an organization.

## Usage

```typescript
import { deno } from '@computesdk/deno';

const compute = deno({ region: 'ams' });
const sandbox = await compute.instances.create({ envs: { NODE_ENV: 'production' } });

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.destroy();
```

### Configuration Options

```typescript
interface DenoConfig {
  /** Deno Deploy access token - if not provided, will use DENO_DEPLOY_TOKEN */
  token?: string;
  /** Organization slug for a personal token - if not provided, will use DENO_DEPLOY_ORG */
  org?: string;
  /** Region to create sandboxes in: 'ord' (Chicago, default) or 'ams' (Amsterdam) */
  region?: 'ord' | 'ams';
  /** Execution timeout in milliseconds */
  timeout?: number;
}
```

### Create Options

- `envs` starts the sandbox with those environment variables.
- `snapshotId` or `templateId` boots from a bootable snapshot or volume as the root filesystem.
- `labels` and `name` label the sandbox; Deno Deploy allows up to five labels.
- `memory` sets the memory size (default `1280MiB`).
- `volumes` mounts volumes as `{ "/mount/path": "volume-id-or-slug" }`, or use the unified volume format.
- `allowNet` restricts outbound requests to the listed hosts.

### Ports

`getUrl({ port })` publishes the port and returns a public HTTPS URL. The URL is
unauthenticated: anyone who knows it can reach the service. `protocol: 'wss'`
returns the WebSocket form of the same URL.

### Lifecycle

- `destroy()` kills the sandbox. A sandbox that already exited is treated as destroyed.
- `list()` connects to every sandbox in the organization, so it can be slower than
  providers whose list endpoint returns handles directly.
- Sandboxes default to Deno Deploy's `session` timeout: they are destroyed when the
  creating client disconnects.

## Limitations

- No template builds. Boot a snapshot with `snapshotId` for a prepared starting point.
- The SDK uses a WebSocket per sandbox; Bun is not supported by `@deno/sandbox`.
- Directory entries carry names and types only; `readdir` does not report sizes.
