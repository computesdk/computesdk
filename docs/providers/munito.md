---
description: >-
  Munito AI provider for ComputeSDK - EU Firecracker microVM sandboxes with
  sub-second boot, native command streaming, filesystem endpoints,
  memory-preserving pause and resume, and preview URLs.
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

# Munito

[Munito AI](https://munito.ai) provider for ComputeSDK - EU-hosted Firecracker microVM sandboxes running in France (`eu-west`) with sub-second boot, native NDJSON command streaming, filesystem endpoints, memory-preserving pause and resume, and public or signed port URLs.

## Installation & Setup

```bash
npm install @computesdk/munito
```

Create an API key at [console.munito.ai](https://console.munito.ai) and add it to your `.env` file:

```bash
MUNITO_API_KEY=mto_your_api_key
```

To pin requests to the dedicated EU hostname, optionally set `MUNITO_BASE_URL=https://api.eu.munito.ai`.

## Usage

```typescript
import { munito } from '@computesdk/munito';

const provider = munito({
  apiKey: process.env.MUNITO_API_KEY,
});

// Create a 2 vCPU / 4 GiB sandbox
const sandbox = await provider.instances.create({ sizeClass: 'md' });

// Run a command with live output streaming
const result = await sandbox.runCommand('echo "Hello from Munito!"', {
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(result.exitCode);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface MunitoConfig {
  /** Munito API key (`mto_...`). Falls back to `MUNITO_API_KEY`. */
  apiKey?: string;
  /** API origin. Falls back to `MUNITO_BASE_URL`, then `https://api.munito.ai`. */
  baseUrl?: string;
  /** Default template (`base`, `ubuntu`, `agent`, `desktop`, `ci`, or a custom template). */
  template?: string;
  /** Default CPU class (`'eco'`, `'standard'`, or `'performance'`). */
  cpuKind?: 'eco' | 'standard' | 'performance';
  /** Outbound internet access for new sandboxes (default `true`; pass `false` for air-gapped). */
  internet?: boolean;
  /** Default `persistent` flag (default `false`; auto-enabled for timeouts over 24 h). */
  persistent?: boolean;
  /** Default sandbox lifetime in ms (server default 3600000 = 1 h). */
  timeout?: number;
  /** Account billing tier for declared max lifetime: `'trial'` (2 h) or `'paid'` (30 d). */
  lifetimePlan?: 'trial' | 'paid';
  /** Default TTL in seconds for signed private port URLs (default 3600). */
  signedUrlExpiresInSeconds?: number;
  /** How long `create()` waits for a `pending` sandbox to reach `running`, in ms (default 120000). */
  readyTimeoutMs?: number;
  /** Maximum bytes buffered from one file read or command response (default 64 MiB). */
  maxResponseBytes?: number;
}
```

### Create Options

- `sizeClass`: standard size tier (`xs` through `2xl`). See [Sizes](#sizes).
- `size`: native Munito preset (`'tiny'`, `'small'`, `'default'`, `'large'`), instead of `sizeClass`.
- `vcpus` and `memory_mib`: custom machine shape (1-16 vCPU, 512-32768 MiB in 256 MiB steps), instead of `sizeClass`.
- `disk_gib`: root disk size from 10 to 100 GiB (default 10).
- `templateId`: built-in template (`base`, `ubuntu`, `agent`, `desktop`, `ci`) or a custom workspace template name/ID.
- `cpuKind`: `'eco'`, `'standard'`, or `'performance'`.
- `internet`: override outbound internet access (`true` by default; `false` for air-gapped sandboxes).
- `persistent`: enable memory-preserving pause/resume and lifetimes up to 30 days on paid plans.
- `timeout`: sandbox lifetime in milliseconds.
- `envs`: environment variables injected into the sandbox.
- `metadata`: string key-value labels attached to the sandbox.
- `ports` / `publicPorts`: TCP ports exposed publicly at creation time.

## Templates

`provider.template.list()` returns Munito's five built-in templates (`base`, `ubuntu`, `agent`, `desktop`, `ci`) together with your workspace's custom container templates.

- `provider.template.create({ name, image, registryAuth? })` builds a custom template from a `linux/amd64` container image.
- `provider.template.delete(templateId)` removes a custom template (built-in templates cannot be deleted).

## Lifetime, pause and resume

- Default lifetime is 1 hour (`3_600_000` ms). Trial accounts cap at 2 hours; paid accounts support up to 24 hours on ephemeral sandboxes and 30 days (`2_592_000_000` ms) on persistent sandboxes.
- Set `lifetimePlan: 'paid'` on `munito(...)` to advertise the 30-day ceiling to `minLifetimeMs` checks (for example, 72-hour jobs). When `timeout` exceeds 24 hours, the adapter sets `persistent: true` automatically unless `persistent: false` is explicit.
- `getExpiresAt()` and `extendLifetime(ms)` read and extend the live deadline.
- `pause()` checkpoints both filesystem and memory/running processes on persistent sandboxes, and `resume()` restores them (`provider.instances.pause` is `{ memory: true, createOptions: { persistent: true } }`).

## Sizes

| `sizeClass` | Munito shape | vCPU / RAM |
|---|---|---|
| `xs` | `size: 'small'` | 1 / 1 GiB |
| `sm` | `vcpus: 1, memory_mib: 2048` | 1 / 2 GiB |
| `md` | `size: 'default'` | 2 / 4 GiB |
| `lg` | `size: 'large'` | 4 / 8 GiB |
| `xl` | `vcpus: 8, memory_mib: 16384` | 8 / 16 GiB |
| `2xl` | `vcpus: 16, memory_mib: 32768` | 16 / 32 GiB |

Every size defaults to a 10 GiB root disk (`resolved.diskMiB: 10240`), expandable up to 100 GiB with `disk_gib`. `3xl` is `unsupported` (16 vCPU / 32 GiB maximum). The `desktop` and `ci` templates require at least 2 vCPU / 4 GiB (`md` or larger). Combining `sizeClass` with `size`, `vcpus`, or `memory_mib` throws a `conflict` error. See [Sandbox sizes](../reference/sizes.md).

## Regions

Munito Sandboxes run in France (`eu-west`), satisfying both `eu-west` and broad `eu` placement requests. See [Sandbox regions](../reference/regions.md).

## Notes

- Commands run in `/bin/bash -lc` from `/workspace` unless `cwd` is given.
- Foreground `runCommand` runs up to 30 minutes (`provider.instances.commandLimit` is `{ maxMs: 1800000, defaultMs: 300000 }`). Passing `onStdout` or `onStderr` uses native NDJSON streaming; `background: true` starts a detached command via `/commands`.
- `readFile`, `writeFile`, `readdir`, and `remove` use Munito's native `/files` endpoints (`writeFile` creates parent directories up to 100 MiB; `readFile` enforces `maxResponseBytes`, 64 MiB by default).
- `getUrl({ port })` exposes the port publicly and returns its HTTPS URL (or `wss://` with `protocol: 'wss'`). Pass `{ port, public: false }` to issue a signed URL for a private port.
- See the [Munito Sandboxes documentation](https://docs.munito.ai/sandboxes) for API details and pricing.
