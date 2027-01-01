---
description: >-
  Run Cloud provider for ComputeSDK - Firecracker microVM sandboxes with configurable
  CPU, memory and disk, native file reads and writes, pause/resume, snapshots,
  expiring port URLs and idle pause.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# Run Cloud

[Run Cloud](https://run.cloud) provider for ComputeSDK - each sandbox is a Firecracker
microVM with configurable CPU, memory and disk, built on the official `@run-cloud/sdk`.

## Installation & Setup

```bash
npm install computesdk @computesdk/run-cloud
```

Create an API key in the [Run Cloud dashboard](https://run.cloud) and export it:

```bash
export RUN_CLOUD_API_KEY=rc_live_your_key
```

`RUN_CLOUD_API_TOKEN` is read when `RUN_CLOUD_API_KEY` is not set. The API URL
defaults to `https://api.run.cloud`; set `RUN_CLOUD_API_URL` only for a custom
Run Cloud deployment.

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
console.log(await sandbox.filesystem.readFile('/tmp/result.txt'));

// Snapshots keep the disk, not /tmp or running processes.
const snapshot = await compute.snapshot.create(sandbox.instanceId, {
  name: 'after-setup',
});
await sandbox.destroy();

const restored = await compute.instances.create({
  snapshotId: snapshot.id,
  name: 'restored-task',
});
await restored.destroy();
```

The provider can also be used directly:

```typescript
const cloud = runCloud({ apiKey: process.env.RUN_CLOUD_API_KEY });
const sandbox = await cloud.instances.create({ cpu: 1, memory: 1024 });
```

## Configuration

```typescript
interface RunCloudConfig {
  /** Falls back to RUN_CLOUD_API_KEY, then RUN_CLOUD_API_TOKEN. */
  apiKey?: string;
  /** Falls back to RUN_CLOUD_API_URL, then https://api.run.cloud. */
  apiUrl?: string;
  /** Custom fetch implementation, useful in proxies and tests. */
  fetch?: typeof fetch;
  /** Default registered OCI image. Defaults to runcloud/agent-base. */
  image?: string;
  /** Default vCPUs. Fractional values are allowed. */
  cpu?: number;
  /** Default memory in MiB. */
  memory?: number;
  /** Default writable disk quota in GiB. */
  disk?: number;
  /** Seconds of inactivity before Run Cloud pauses the sandbox. 0 disables it. */
  idlePauseSeconds?: number;
  /** Sandbox lifetime in milliseconds. 0 disables expiry. */
  timeout?: number;
  /** Destroy the sandbox at the lifetime deadline instead of keeping it resumable. */
  onTimeout?: 'destroy';
  region?: string;
  orgId?: string;
  /** Default command timeout in milliseconds. Defaults to 300000 (5 minutes). */
  commandTimeout?: number;
  /** Lifetime of public port URLs in seconds: a whole number from 60 to 86400. Defaults to 3600. */
  tunnelTtlSeconds?: number;
}
```

- When a sandbox reaches its `timeout` it stays resumable by default.
  `onTimeout: 'destroy'` (on the factory or on one create/restore) deletes it
  instead, for a hard limit such as a CI job; it needs a positive timeout.
- Without `timeout`, Run Cloud's default lifetime is 5 minutes.
  `extendLifetime` is not available: Run Cloud's `setTimeout` restarts the
  window from now, and a sandbox doesn't report when its timer fires, so its
  deadline can't be moved. A `timeout` over 24 hours sends no timer, so the
  sandbox runs until destroyed.
- `templateId` and `image` both pick a registered Run Cloud OCI image.
  `snapshotId` restores a snapshot.

### Per-create options

| Option | Fresh create | Snapshot restore |
|---|---|---|
| `cpu`, `memory`, `disk`, `region`, `name` | yes | yes |
| `timeout` (ms) or `timeoutSeconds` | yes | yes |
| `onTimeout` | yes | yes |
| `image` / `templateId` | yes | throws |
| `idlePauseSeconds`, `orgId` | yes | throws |
| `idempotencyKey` | yes (one is generated if you leave it out) | throws |
| `envs` | throws | throws |

A restore throws on options it cannot apply instead of ignoring them. This
includes factory defaults: a `runCloud({ idlePauseSeconds })` or
`runCloud({ orgId })` provider cannot restore snapshots.

## Supported Operations

| Method | Notes |
|---|---|
| `create` | Fresh image boot or snapshot restore; waits until the sandbox is `running` (up to 10 minutes) and destroys it if it fails to start |
| `getById` | `null` when the sandbox does not exist or is destroyed, failed or interrupted |
| `list` | Running sandboxes visible to the API key |
| `destroy` | No error when the sandbox is already gone |
| `runCommand` | `cwd`, per-command `env`, `timeout`, `onStdout`/`onStderr` streaming and `background` commands |
| `getInfo` | Refreshes state and resources from Run Cloud |
| `getUrl` | Expiring public URL for a port; reused until near expiry, then replaced |
| `pause` / `resume` | Memory, `/tmp` and running processes survive |
| Filesystem | `readFile`/`writeFile` use Run Cloud's file API; `mkdir`, `readdir`, `exists` and `remove` run shell commands |
| Snapshots | Create, list (filter by `sandboxId`, `limit`), delete, and restore through `snapshotId` |

## Notes

- **No sandbox-level `envs`.** Passing `envs` to `create` throws. Pass variables
  per command instead:

  ```typescript
  await sandbox.runCommand('echo "$MODEL"', { env: { MODEL: 'gpt-5' } });
  ```

- **Idle pause.** Run Cloud pauses an idle sandbox. Commands and file reads and
  writes on a paused sandbox resume it and retry once.
- **Snapshots keep the disk only.** `/tmp` is in memory, so its files are not in
  the snapshot, and neither are running processes. The source sandbox keeps
  running.
- **Port URLs are secrets.** The random hostname from `getUrl` is the only thing
  protecting the port. Do not write it to public logs. It expires after
  `tunnelTtlSeconds` and is removed when the sandbox is deleted.
- `sandbox.getInstance()` returns a `RunCloudSandbox` with the official `Client`
  and the latest native sandbox record.
