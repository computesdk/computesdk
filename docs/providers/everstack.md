---
description: >-
  Everstack provider for ComputeSDK - Firecracker microVM sandboxes with a
  shell, a filesystem, stop and resume, and signed URLs for any port.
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

# Everstack

[Everstack](https://everstack.ai) provider for ComputeSDK - Firecracker microVM sandboxes with a shell, a filesystem, stop and resume, and signed URLs for any port.

## Installation & Setup

```bash
npm install @computesdk/everstack
```

Create an API key in your Everstack console under Settings > API keys, and add it to a `.env` file with your instance's URL. Everstack serves each organization's API on its own instance host:

```bash
EVERSTACK_API_KEY=sk-mf-your_api_key
EVERSTACK_BASE_URL=https://<instance>.eu-gra-1.everstack.ai
```

## Usage

```typescript
import { everstack } from '@computesdk/everstack';

const compute = everstack({
  apiKey: process.env.EVERSTACK_API_KEY,
  baseUrl: process.env.EVERSTACK_BASE_URL,
});

// Create a sandbox with 2 vCPU / 2 GiB
const sandbox = await compute.instances.create({ size: 'medium' });

// Run a command
const result = await sandbox.runCommand('echo "Hello from Everstack!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface EverstackConfig {
  /** Everstack API key - if not provided, will use EVERSTACK_API_KEY env var */
  apiKey?: string;
  /** Your instance URL - if not provided, will use EVERSTACK_BASE_URL env var */
  baseUrl?: string;
  /** Minutes without activity before an idle sandbox stops (plan default 15; 0 turns idle stops off) */
  autoStopMinutes?: number;
  /** How long create waits for the sandbox to start, in ms (default 120000) */
  readyTimeoutMs?: number;
  /** Most bytes read from one command result or file download (default 64 MiB); more throws */
  maxResponseBytes?: number;
}
```

### Create Options

- `sizeClass`: see [Sizes](#sizes).
- `size`: Everstack's own machine profile, `'nano'`, `'small'`, `'medium'`, `'large'` or `'xlarge'`, instead of `sizeClass`.
- `templateId`: a built-in Everstack template, by slug or id (`python` or `tpl_python`). The template sets the image,
  environment and a default machine (0.5 vCPU, 512 MiB); a `size` you pass still wins.
- `snapshotId`: an Everstack image snapshot. The sandbox boots from the image the snapshot recorded; files from the
  snapshotted sandbox are not carried over.
- `name`: the sandbox's name.
- `metadata`: stored as the sandbox's labels; values become strings.
- `envs`: applied to every command the sandbox runs.
- `autoStopMinutes`: overrides the provider's idle-stop window for this sandbox.

## Templates

`provider.template.list()` returns Everstack's built-in templates (`node`, `deno`, `python`, `go`, `rust`, `ubuntu`),
each with its `id`, `slug`, `image` and default machine. Pass one as `templateId` when creating a sandbox. The catalog
is built in, so `template.create` and `template.delete` throw.

Snapshots are not exposed through `provider.snapshot` yet: Everstack's filesystem checkpoints aren't generally
available, and its image snapshots don't capture a sandbox's files.

## Lifetime, pause and resume

A sandbox runs until it is destroyed, so `provider.instances.lifetime` is `{ unbounded: true }` and `timeout` sets nothing. After a period without activity Everstack stops it (15 minutes by default; `autoStopMinutes` changes it).

`pause()` stops the sandbox and `resume()` boots it again. The `/workspace` disk survives; memory, running processes and files elsewhere don't (`provider.instances.pause.memory: false`). `getInfo()` reports a stopped sandbox as `stopped`.

## Sizes

| `sizeClass` | Everstack size | vCPU / RAM |
|---|---|---|
| `xs` | `small` | 1 / 1 GiB |

Every profile has a 20 GiB disk. Everstack's profiles carry 1 GiB per vCPU (`nano` 0.5 / 0.5, `small` 1 / 1, `medium` 2 / 2, `large` 4 / 4, `xlarge` 8 / 8), so `sm` through `3xl` are `unsupported`; pass the native `size` to use those profiles. `sizeClass` with `size` is a conflict. Your plan sets the largest profile you can start. See [Sandbox sizes](../reference/sizes.md).

## Notes

- Commands run through `sh -c` as `root`, from `/workspace` unless a `cwd` is given.
- A command can run for up to 59 minutes, and a longer `timeout` is capped there; without a `timeout` it is stopped after 5 minutes (`provider.instances.commandLimit` is `{ maxMs: 3540000, defaultMs: 300000 }`).
- A running command counts as activity, so the idle auto-stop doesn't interrupt it. If the sandbox is stopped mid-command anyway, `runCommand` throws an error that says so.
- `readFile` and `writeFile` move the whole file in one request and create parent directories. Writes go up to 64 MiB; reads up to `maxResponseBytes` (64 MiB by default), past which `readFile` throws instead of holding the file in memory. A command's output can't reach that limit: Everstack keeps at most 1 MiB each of stdout and stderr.
- `getUrl({ port })` returns a signed preview URL, valid for an hour. The URL carries its token, so whoever holds it can open it.
