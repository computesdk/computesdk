# @computesdk/munito

[Munito AI](https://munito.ai) provider for ComputeSDK: EU-hosted Firecracker microVM sandboxes with sub-second boot, native command streaming, filesystem endpoints, memory-preserving pause and resume, and public or signed preview URLs.

## Installation

```bash
npm install @computesdk/munito
```

## Setup

1. Create an API key at [console.munito.ai](https://console.munito.ai) (keys start with `mto_`).
2. Set `MUNITO_API_KEY` in your environment:

```bash
export MUNITO_API_KEY=mto_your_api_key
```

## Quick Start

```typescript
import { munito } from '@computesdk/munito';

const provider = munito({ apiKey: process.env.MUNITO_API_KEY });
const sandbox = await provider.instances.create({ sizeClass: 'md' });

const result = await sandbox.runCommand('uname -a');
console.log(result.stdout);

await sandbox.destroy();
```

## Sizes

Munito supports six standard ComputeSDK size classes (`xs` through `2xl`), each with a 10 GiB default root disk (configurable up to 100 GiB via `disk_gib`):

| `sizeClass` | Munito shape | vCPU / RAM |
|---|---|---|
| `xs` | `size: 'small'` (snapshot preset) | 1 / 1 GiB |
| `sm` | `vcpus: 1, memory_mib: 2048` | 1 / 2 GiB |
| `md` | `size: 'default'` (snapshot preset) | 2 / 4 GiB |
| `lg` | `size: 'large'` (snapshot preset) | 4 / 8 GiB |
| `xl` | `vcpus: 8, memory_mib: 16384` | 8 / 16 GiB |
| `2xl` | `vcpus: 16, memory_mib: 32768` | 16 / 32 GiB |

`3xl` (32 vCPU / 64 GiB) is `unsupported`. You can also pass Munito's native `size` (`'tiny'`, `'small'`, `'default'`, `'large'`) or custom `vcpus` (1-16) and `memory_mib` (512-32768 in 256 MiB steps) without `sizeClass`. The `desktop` and `ci` built-in templates require at least 2 vCPU / 4 GiB (`md` or larger).

## Options

- `sizeClass`: standard size tier (`xs` through `2xl`).
- `size` or `vcpus` + `memory_mib`: native Munito machine shape (cannot be combined with `sizeClass`).
- `disk_gib`: root disk size from 10 to 100 GiB (default 10).
- `templateId`: built-in template (`base`, `ubuntu`, `agent`, `desktop`, `ci`) or a custom workspace template name/ID.
- `cpuKind`: `'eco'` (default), `'standard'`, or `'performance'`.
- `internet`: outbound internet access (defaults to `true` in this adapter; pass `false` for air-gapped sandboxes).
- `persistent`: enable memory-preserving `pause()`/`resume()` and up to 30-day lifetimes on paid plans.
- `timeout`: sandbox lifetime in milliseconds (default 1 hour).
- `envs`: environment variables injected into the sandbox.
- `metadata`: string key-value labels attached to the sandbox.
- `ports` / `publicPorts`: TCP ports exposed publicly at creation time.

## Commands, streaming, and files

- Commands run in `/bin/bash -lc` from `/workspace` unless `cwd` is specified.
- Foreground `runCommand` runs up to 30 minutes (`commandLimit.maxMs: 1_800_000`, untimed default 5 minutes). Pass `onStdout`/`onStderr` for live NDJSON streaming, or `background: true` to run detached via `/commands`.
- `readFile`, `writeFile`, `readdir`, and `remove` call Munito's native `/files` endpoints (`writeFile` creates parent directories automatically, up to 100 MiB). `readFile` enforces `maxResponseBytes` (default 64 MiB).
- `getUrl({ port })` exposes the port publicly and returns its HTTPS URL (or `wss://` with `protocol: 'wss'`). Pass `{ port, public: false }` to generate a time-limited signed URL for a private port.

## Lifetime, pause and resume

- Default timeout is 1 hour. Trial accounts cap at 2 hours; paid accounts support up to 24 hours on ephemeral sandboxes and 30 days on persistent sandboxes. Pass `lifetimePlan: 'paid'` in `munito(...)` to declare your paid account's 30-day ceiling (timeouts over 24 hours automatically set `persistent: true` unless `persistent: false` is passed).
- `getExpiresAt()` and `extendLifetime(ms)` read and move the live deadline.
- `pause()` and `resume()` checkpoint both filesystem and memory/running processes on persistent sandboxes (`pause.memory: true`, `pause.createOptions: { persistent: true }`).

```typescript
const persistent = await provider.instances.create({ persistent: true });
await persistent.pause();
await persistent.resume();
```

## Templates

`provider.template.list()` returns Munito's five built-in templates (`base`, `ubuntu`, `agent`, `desktop`, `ci`) plus any custom workspace templates. Use `provider.template.create({ name, image })` to build a custom template from a `linux/amd64` container image, and `provider.template.delete(id)` to delete a custom template.

## Configuration

| Option | Environment variable | Default |
|---|---|---|
| `apiKey` | `MUNITO_API_KEY` | |
| `baseUrl` | `MUNITO_BASE_URL` | `https://api.munito.ai` |
| `template` | | `'base'` |
| `cpuKind` | | `'eco'` |
| `internet` | | `true` |
| `persistent` | | `false` |
| `timeout` | | `3600000` (1 h) |
| `lifetimePlan` | | conservative trial cap (`2 h`, with `maxMsByPlan`) |
| `signedUrlExpiresInSeconds` | | `3600` |
| `readyTimeoutMs` | | `120000` |
| `maxResponseBytes` | | `67108864` (64 MiB) |
