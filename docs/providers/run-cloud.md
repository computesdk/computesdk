---
description: >-
  Run Cloud provider for ComputeSDK - Firecracker microVM sandboxes with configurable
  CPU, memory and disk, native file reads, snapshots, expiring port URLs and idle pause.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
---

# Run Cloud

[Run Cloud](https://run.cloud) runs commands inside Firecracker microVM sandboxes
with configurable CPU, memory and disk, native file reads, snapshots and
automatic idle pause.

## Installation & Setup

```bash
npm install computesdk @computesdk/run-cloud
```

Create an API key in the [Run Cloud dashboard](https://run.cloud) and export it:

```bash
export RUN_CLOUD_API_KEY=rc_live_your_key
```

`RUN_CLOUD_API_TOKEN` is a backwards-compatible alias. Set `RUN_CLOUD_API_URL`
only when targeting a custom Run Cloud deployment.

## Usage

```typescript
import { compute } from 'computesdk';
import { runCloud } from '@computesdk/run-cloud';

compute.setConfig({
  provider: runCloud({
    apiKey: process.env.RUN_CLOUD_API_KEY,
    cpu: 2,
    memory: 4096,
    disk: 40,
  }),
});

const sandbox = await compute.instances.create({
  templateId: 'runcloud/agent-base',
  name: 'agent-task',
});

const result = await sandbox.runCommand('node --version');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/result.txt', result.stdout);
await sandbox.destroy();
```

## Configuration

```typescript
interface RunCloudConfig {
  apiKey?: string;
  apiUrl?: string;
  fetch?: typeof fetch;
  image?: string;
  cpu?: number;
  memory?: number;
  disk?: number;
  idlePauseSeconds?: number;
  timeout?: number;
  onTimeout?: 'destroy';
  region?: string;
  orgId?: string;
  commandTimeout?: number;
  tunnelTtlSeconds?: number;
}
```

- `cpu` accepts fractional vCPU values; `memory` is MiB; `disk` is GiB.
- `timeout` and `commandTimeout` are milliseconds.
- Expiry keeps a sandbox resumable by default. `onTimeout: 'destroy'` makes it a
  hard lifetime limit and needs a positive timeout; `timeout: 0` disables expiry.
- `tunnelTtlSeconds` controls public port URL lifetime; it defaults to one hour.
- `idlePauseSeconds` is seconds; `0` disables automatic pause.
- `templateId` and `image` both select a registered Run Cloud OCI image;
  `snapshotId` restores a snapshot.
- Fresh creates accept per-create `cpu`, `memory`, `disk`, `idlePauseSeconds`,
  `timeoutSeconds`, `onTimeout`, `region`, `name`, `orgId` and `idempotencyKey`.
  Snapshot restores accept the overrides the restore API can apply and reject the
  rest instead of ignoring them.

## Supported Operations

| Method | Notes |
|---|---|
| `create` | Fresh image boot or snapshot restore |
| `getById` | `null` when the sandbox does not exist |
| `list` | Running sandboxes visible to the API key |
| `destroy` | Idempotent when the sandbox is already gone |
| `runCommand` | `cwd`, command-scoped env, timeouts, streaming callbacks and detached commands |
| `getInfo` | Refreshes state and resources from Run Cloud |
| `getUrl` | Opens an expiring capability URL |
| Filesystem | Native reads; shell-backed write, mkdir, list, exists and remove |
| Snapshots | Create, list, delete, and restore through `snapshotId` |

## Notes

- Run Cloud does not support persistent sandbox-level `envs`. Pass command-scoped
  variables with `runCommand(command, { env: { ... } })`.
- Tunnel hostnames are random bearer capabilities: they expire and are removed
  when the tunnel or sandbox is deleted. Do not write them to public logs.
- `sandbox.getInstance()` returns a `RunCloudSandbox` handle with the official
  `Client` and the latest native sandbox record.
