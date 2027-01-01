---
description: >-
  inis.run provider for ComputeSDK - Firecracker microVMs in the EU with command
  streaming, files, port URLs, pause with memory kept, checkpoints, templates and
  volumes.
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

# inis.run

[inis.run](https://inis.run) provider for ComputeSDK. Isolated Linux VMs in the EU, with a median start under a second.

The default `base` template is Debian 13 with Node.js and Python. Commands run in `/workspace` as the `sandbox` user, which has sudo.

## Installation & Setup

```bash
npm install @computesdk/inis
```

Create an API key at [app.inis.run](https://app.inis.run) and add it to a `.env` file:

```bash
INIS_API_KEY=your_inis_api_key
```

## Usage

```typescript
import { inis } from '@computesdk/inis';

const compute = inis({ apiKey: process.env.INIS_API_KEY });

const sandbox = await compute.instances.create();
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/workspace/hello.py', 'print("Hello from inis.run!")');
console.log((await sandbox.runCommand('python3 hello.py')).stdout);

await sandbox.destroy();
```

### Configuration Options

```typescript
interface InisConfig {
  /** API key (default: the INIS_API_KEY env var) */
  apiKey?: string;
  /** API base URL (INIS_BASE_URL; default https://api.inis.run) */
  baseUrl?: string;
  /** Template booted when create() names none (default: base) */
  template?: string;
  /** Prefix for generated session names, for a key that requires one (INIS_NAME_PREFIX) */
  namePrefix?: string;
  /** HTTP timeout for each API request, in ms (default 120000) */
  requestTimeoutMs?: number;
  /** inis.run's outbound network policy for every session, e.g. { mode: 'deny', allow: ['api.openai.com'] } */
  egressPolicy?: { mode?: 'allow' | 'deny'; allow?: string[] };
  /** Timeout for commands run without one, in ms (default 30000, at most 3600000) */
  commandTimeoutMs?: number;
  /** Run commands as root through sudo (default false) */
  runAsRoot?: boolean;
}
```

`create()` accepts `templateId` (an official template like `python-3.13` or `node-24`, or your own), `snapshotId` (a checkpoint id, `ckpt_…`; a saved template goes in `templateId`), `metadata` (stored as labels), `timeout` (a lifetime of up to 24 hours; a longer one sets none) and `volumes` (one read-write volume by id, at any `mountPath`). Set size with `sizeClass`, or pass native `vcpus` and `memMb`. Other `@inis-run/sdk` session options, such as `idleTimeoutMs` and `diskGb`, pass through. `egress` is ComputeSDK's egress router; inis.run's own policy is `egressPolicy` above. A session from `snapshotId` keeps its checkpoint's template, size, environment and network policy, so `create` throws if `snapshotId` is combined with `envs`, `templateId`, a size or `egressPolicy`.

## Standard sizes

Without a size, a session uses the account default (1 vCPU / 2 GiB). `sizeClass` maps to exact VM sizes:

| `sizeClass` | Shape |
| --- | --- |
| `xs` | 1 vCPU / 1024 MiB |
| `sm` | 1 vCPU / 2048 MiB |
| `md` | 2 vCPU / 4096 MiB |
| `lg` | 4 vCPU / 8192 MiB |
| `xl` | 8 vCPU / 16384 MiB |

`2xl` and `3xl` are unsupported. Sessions started from a checkpoint or on a volume keep their source's size, so `sizeClass` cannot be combined with `snapshotId` or `volumes`.

## Commands, files and ports

- **Commands** - `runCommand` runs in a bash login shell. A timed-out command exits with code 124. With `runAsRoot: true`, commands run as root through sudo, with the sandbox user's PATH plus the sbin directories, its working directory and root's HOME (`/root`).
- **Root-owned files** - Files that root commands create are owned by root. With `runAsRoot`, file calls the API cannot complete on them go through sudo.
- **Streaming** - `onStdout` and `onStderr` stream from the exec API.
- **Processes** - `startProcess` runs the process in the session's shell and tracks it through ComputeSDK's shell process layer.
- **Filesystem** - Relative paths resolve against `/workspace`. Paths under it use inis.run's file API, large files through its streaming endpoint, and files of 32 MiB or more as four parallel parts. Such a write briefly leaves hidden `.csdk-*` part files beside the target, then renames the joined file over it. Without `runAsRoot`, such a write fails in a directory only root can write. Other paths, symlinks and directory listings go through the shell.
- **Ports** - `getUrl({ port })` returns a public URL. With `public: false` the URL carries the session's ingress token instead.
- **Pause** - `pause()` keeps memory and running processes; `resume()` or the next command picks up where they stopped.
- **Snapshots** - `snapshot.create(id)` checkpoints memory and disk without stopping the session. `create({ snapshotId })` starts a new session from it, processes still running. Delete with `snapshot.delete(id)`.
- **Templates** - `template.create({ name, instanceId })` saves a session; `template.create({ name, image })` imports a public OCI image and waits until it is ready (up to 15 minutes; `wait: false` returns it queued). Start from one with `create({ templateId })`.

```typescript
// Save a set-up session as a template and start others from it
await sandbox.runCommand('sudo npm install -g typescript');
const template = await compute.template.create({ name: 'node-tools', instanceId: sandbox.instanceId });
const worker = await compute.instances.create({ templateId: template.id });

// Or checkpoint a running session and start a copy of it
const snapshot = await compute.snapshot.create(worker.instanceId);
const copy = await compute.instances.create({ snapshotId: snapshot.id });
```

## Limitations

- **Command timeout** - A command stops after 30 seconds (or `commandTimeoutMs`) unless `timeout` is set, up to 1 hour.
- **Lifetime** - Sessions run until you destroy them. `timeout` sets a lifetime of up to 24 hours. A session awake for 24 hours pauses and resumes once, taking a few seconds.
- **Concurrency** - An account runs up to 10 live sessions at once by default. More fail with `account_concurrency_exceeded`.
- **Sized sessions** - Sessions created with `sizeClass` (or `vcpus`/`memMb`) share an awake cap, 8 vCPU / 16 GiB by default on a funded account.
- **Snapshots** - `snapshot.list` needs `{ instanceId }`: checkpoints are listed per session.
- **Volumes** - A session takes one read-write volume, which is its `/workspace`; another `mountPath` is a bind mount of it (needs sudo). One session, live or paused, holds a volume at a time. Volumes have ids, not names (`volume.create` ignores `name`).
- **Images** - `create({ image })` is not supported. Import the image as a template first.
- **Region** - Sessions run in the EU only, so `regionMode: 'only'` with a US `regionClass` fails at create time.

## Billing

Awake time is billed per vCPU-hour and GB-hour of RAM; disk per GB-month. A paused session pays for disk only. See [pricing](https://inis.run/pricing).
