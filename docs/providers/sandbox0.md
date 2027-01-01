---
description: >-
  Sandbox0 provider for ComputeSDK - fast persistent sandboxes with command
  execution and native filesystem access.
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

# Sandbox0

Sandbox0 provides fast persistent cloud sandboxes with shell command execution and native filesystem operations.

## Start with the router

[Install the CLI](../getting-started/installation.md#cli), then create a sandbox pinned to Sandbox0:

```bash
compute new sandbox0
```

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Sandbox0 key.

To call Sandbox0 directly from your own code with your own credentials, use the adapter package below.

## Installation & Setup

```bash
npm install computesdk @computesdk/sandbox0
```

Set a Sandbox0 team API key:

```bash
export SANDBOX0_TOKEN=your_sandbox0_token
```

`SANDBOX0_BASE_URL` is optional and defaults to `https://api.sandbox0.ai`.
For automated team workloads, set it to the team's home-region endpoint so
requests go directly to the regional gateway.

An interactive access token can also be used by setting both
`SANDBOX0_TOKEN` and `SANDBOX0_TEAM_ID`.

## Usage

```typescript
import { compute } from 'computesdk';
import { sandbox0 } from '@computesdk/sandbox0';

compute.setConfig({
  provider: sandbox0({
    token: process.env.SANDBOX0_TOKEN,
    hardTtl: 600,
  }),
});

const sandbox = await compute.instances.create({
  templateId: 'coding-agent',
  memory: 256,
});

const result = await sandbox.runCommand('node --version');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/result.txt', result.stdout);
console.log(await sandbox.filesystem.readFile('/tmp/result.txt'));

await sandbox.destroy();
```

## Configuration Options

```typescript
interface Sandbox0Config {
  token?: string;
  teamId?: string;
  baseUrl?: string;
  templateId?: string;
  ttl?: number;
  hardTtl?: number;
  memory?: number | string;
  envs?: Record<string, string>;
  commandTimeout?: number;
}
```

Numeric memory values are interpreted as MiB. `ttl` and `hardTtl` use seconds; `commandTimeout` uses milliseconds. When `templateId` is omitted, the provider uses `SANDBOX0_TEMPLATE` and then falls back to `coding-agent`.

Per-create `templateId`, `snapshotId`, `memory`, `envs`, `ttl`, `hardTtl`, and `autoResume` options override provider defaults where applicable.

Unified create `timeout` is a sandbox lifetime in milliseconds: positive finite
values are rounded up to seconds and applied to both claim `ttl` and `hardTtl`.
Explicit native per-create `ttl`/`hardTtl` take precedence over `timeout`, which
otherwise takes precedence over the configured defaults. Command timeouts remain
separate and use milliseconds.

`extendLifetime` is not available: Sandbox0's refresh resets the hard deadline
from now rather than moving it later, and doesn't say where a custom duration
puts it.

## Standard sizes

Use `compute.instances.create({ sizeClass: 'md' })` to request a
[standard size](../reference/sizes.md).
Sandbox0 accepts a [claim-time memory override](https://sandbox0.ai/docs/sandbox#sandbox-resources)
and derives CPU from memory. The mappings follow its
[public Cloud allocation](https://sandbox0.ai/pricing) of 1 vCPU per 2 GiB.

| Class | vCPU | Memory (MiB) |
| --- | ---: | ---: |
| `sm` | 1 | 2048 |
| `md` | 2 | 4096 |
| `lg` | 4 | 8192 |
| `xl` | 8 | 16384 |

`xs` claims 2 GiB: 1 GiB would get only 0.5 vCPU, and vCPU picks the size, so
`sizing.resolved` reports 1 vCPU / 2048 MiB. `2xl` and `3xl` exceed the documented 16 GiB limit; Sandbox0 lists no
larger public shape.

Sizing works with `templateId` and `snapshotId` because each claim sets memory
independently of the source filesystem. A standard size overrides configured
default memory, but cannot be combined with a per-create `memory` or other native
CPU/RAM selector. Sandbox0 does not set disk size at claim time.

## Supported Operations

| Method | Supported | Notes |
|---|---|---|
| `create` | ✅ | Claims a Sandbox0 sandbox from a template; supports snapshot restore and memory overrides. |
| `getById` | ✅ | Returns `null` for a missing sandbox. |
| `list` | ✅ | Paginates through sandboxes visible to the team token. |
| `destroy` | ✅ | Idempotent, with bounded retry for throttling and server failures. |
| `runCommand` | ✅ | Uses `sh -lc`; foreground calls follow an asynchronous Context through WebSocket with API polling fallback. Supports `cwd`, env, timeout, and background mode. |
| `getInfo` | ✅ | Uses lifecycle metadata already returned by Sandbox0 without adding a post-create request. |
| `getUrl` | ✅ | Returns the URL of an existing public Sandbox0 service for the requested port. |
| `filesystem` | ✅ | Native read, write, mkdir, list, stat, and delete operations. |

For automated workloads, set `hardTtl` as a safety net in addition to calling `destroy`.

Foreground commands use the requested timeout as both a local deadline and the
Sandbox0 Context TTL. If the WebSocket disconnects before a terminal event, the
provider continues through the Context API. A timeout also triggers a
best-effort Context deletion.

Use `sandbox.getInstance()` for Sandbox0-specific pause/resume, services, snapshots, volumes, and observability APIs.
