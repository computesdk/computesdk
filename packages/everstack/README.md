# @computesdk/everstack

Everstack provider for ComputeSDK: Firecracker microVM sandboxes with a shell, a filesystem, stop and resume, and
signed URLs for any port.

## Installation

```bash
npm install @computesdk/everstack
```

## Setup

1. Create an API key in your Everstack console under Settings > API keys.
2. Set the environment variables. Everstack serves each organization's API on its own instance host, so the base URL is
   your instance's URL:

```bash
export EVERSTACK_API_KEY=sk-mf-your_api_key
export EVERSTACK_BASE_URL=https://<instance>.eu-gra-1.everstack.ai
```

## Quick Start

```typescript
import { everstack } from '@computesdk/everstack';

const compute = everstack({});
const sandbox = await compute.instances.create({ size: 'medium' }); // 2 vCPU / 2 GiB

const result = await sandbox.runCommand('uname -a');
console.log(result.stdout);

await sandbox.destroy();
```

## Sizes

Everstack runs fixed machine profiles, each with a 20 GiB disk:

| `size` | vCPU / RAM | `sizeClass` |
|---|---|---|
| `nano` | 0.5 / 512 MiB | |
| `small` | 1 / 1 GiB | `xs` |
| `medium` | 2 / 2 GiB | |
| `large` | 4 / 4 GiB | |
| `xlarge` | 8 / 8 GiB | |

Profiles carry 1 GiB per vCPU, so only `xs` maps to a standard size class. Pass Everstack's own `size` for the others.
Your plan sets the largest profile you can start. Without a size, Everstack starts a `nano` sandbox.

## Options

- `size`: one of the profiles above.
- `templateId`: a built-in Everstack template, by slug or id (`python` or `tpl_python`). The template sets the image,
  environment and a default machine (0.5 vCPU, 512 MiB); a `size` you pass still wins.
- `snapshotId`: an Everstack image snapshot. The sandbox boots from the image the snapshot recorded; files from the
  snapshotted sandbox are not carried over.
- `name`: the sandbox's name.
- `metadata`: stored as the sandbox's labels (values become strings).
- `envs`: applied to every command the sandbox runs.
- `autoStopMinutes`: minutes without activity before Everstack stops the sandbox (also a provider config option).

Commands run through `sh -c` as `root`, from `/workspace` unless you pass `cwd`. A command can run for up to 59 minutes;
without a `timeout` it is stopped after 5 minutes. A running command counts as activity, so the idle auto-stop doesn't
interrupt it.
`readFile` and `writeFile` transfer the whole file in one request and create parent directories. Writes go up to
64 MiB; reads up to `maxResponseBytes` (64 MiB by default), past which `readFile` throws instead of holding the file
in memory.

`getUrl({ port })` returns a signed preview URL for the port, valid for an hour. The URL carries its token, so whoever
holds it can open it.

## Templates

`provider.template.list()` returns Everstack's built-in templates (`node`, `deno`, `python`, `go`, `rust`, `ubuntu`),
each with its `id`, `slug`, `image` and default machine. Pass one as `templateId` when creating a sandbox. The catalog
is built in, so `template.create` and `template.delete` throw.

Snapshots are not exposed through `provider.snapshot` yet: Everstack's filesystem checkpoints aren't generally
available, and its image snapshots don't capture a sandbox's files.

## Lifetime, stop and resume

A sandbox runs until you destroy it. After a period without activity (15 minutes by default, `autoStopMinutes` to
change it, `0` to turn it off) Everstack stops it. A stopped sandbox keeps its `/workspace` disk.

```typescript
await sandbox.pause();  // stops the sandbox; /workspace is kept
await sandbox.resume(); // boots it again from /workspace
```

Memory, running processes and files outside `/workspace` don't survive a stop.

## Configuration

| Option | Environment variable | Default |
|---|---|---|
| `apiKey` | `EVERSTACK_API_KEY` | |
| `baseUrl` | `EVERSTACK_BASE_URL` | |
| `autoStopMinutes` | | plan default (15) |
| `readyTimeoutMs` | | `120000` |
| `maxResponseBytes` | | `67108864` (64 MiB) |
