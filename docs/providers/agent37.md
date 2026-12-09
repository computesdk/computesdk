---
description: >-
  Agent37 provider for ComputeSDK - persistent Linux sandboxes for AI agents,
  with signed URLs for any port and an optional Performance type whose cores
  are held for it.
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

# Agent37

[Agent37](https://www.agent37.com) provider for ComputeSDK - persistent Linux sandboxes for AI agents, with signed URLs for any port and an optional Performance type whose cores are held for it.

## Start with the router

The fastest way to try Agent37 is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create agent37
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Agent37. You do not need a local Agent37 SDK. If you already have the CLI, run `compute new agent37` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Agent37 key.

To call Agent37 directly from your own code with your own credentials, use the adapter package below.

## Sizes

`instances.create({ sizeClass: 'md' })` requests 2 vCPU/4096 MiB; `lg` requests 4 vCPU/8192 MiB. `sizing.resolved` reports Agent37's default disk for the shape, 4 GB for `md` and 6 GB for `lg` ([instance sizing](https://www.agent37.com/docs/agents-api/instance-sizing)). Other standard tiers are `unsupported` (the vendor has a 4-vCPU ceiling). Native 4-vCPU/16- or 32-GiB shapes are not standard `xl`/`2xl`. See [Sandbox sizes](../reference/sizes.md) for conflicts and type restrictions.

## Installation & Setup

```bash
npm install @computesdk/agent37
```

## Setup

1. Create an API key at [agent37.com/dashboard/cloud/api-keys](https://www.agent37.com/dashboard/cloud/api-keys)
2. Set the environment variable:

```bash
export AGENT37_API_KEY=sk_live_your_api_key
```

## Quick Start

```typescript
import { compute } from 'computesdk';
import { agent37 } from '@computesdk/agent37';

compute.setConfig({
  provider: agent37({ apiKey: process.env.AGENT37_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -v && python3 --version');
console.log(result.stdout);

await sandbox.destroy();
```

Or call the provider factory directly:

```typescript
import { agent37 } from '@computesdk/agent37';

const sdk = agent37({ apiKey: process.env.AGENT37_API_KEY });
const sandbox = await sdk.sandbox.create({ type: 'performance', cpu: 4, memory: 16384 });
```

## Configuration

```typescript
interface Agent37Config {
  /** Agent37 API key - if not provided, will use AGENT37_API_KEY env var */
  apiKey?: string;
  /** API base URL - defaults to AGENT37_BASE_URL, then https://api.agent37.com */
  baseUrl?: string;
  /** Exec base URL - defaults to AGENT37_EXEC_URL, then https://sandbox.agent37.app */
  execUrl?: string;
  /** Run commands as root (default true). Set false to run as the image's own user. */
  runAsRoot?: boolean;
}
```

## Create Options

| Option | Maps to | Notes |
|---|---|---|
| `templateId` | `template` | Template name. Default `agent37-base` (Debian with Node, Python, git and build tools). |
| `type` | `type` | `default`, `performance` (a whole machine whose cores are held for it) or `vm`. |
| `cpu` (or `vcpus`, `cpus`) | `resources.cpu` | vCPUs. Sizes are 2 vCPU / 4 GB, 4 / 8, 4 / 16 and 4 / 32. |
| `memory` (MB, or `memoryMiB`, `memoryMb`) | `resources.memory` | Rounded up to whole GB. |
| `diskMb` (or `diskMiB`) | `resources.disk` | Rounded up to whole GB. |
| `region` | `region` | `us` (default), `eu` or `ap-south`. |
| `envs` | `env` | Environment variables for the sandbox. |
| `name`, `metadata` | `name`, `metadata` | Labels returned on the instance. |

## Features

- **Command execution** with `cwd`, `env` and background commands
- **Filesystem** read, write, list, mkdir, exists and remove
- **Port URLs**: `getUrl({ port })` returns a signed URL that reaches the port without an API key for one hour
- **Persistence**: a sandbox keeps its files and installed packages until you destroy it

## Limitations

- Output is returned when the command finishes; there is no streaming.
- `runCommand`'s `timeout` stops waiting for the result. The command itself keeps running in the sandbox.
- Sandboxes have no lifetime limit, so always call `destroy()` when you are done.

## Links

- [Agent37 API docs](https://www.agent37.com/docs)
- [Pricing](https://www.agent37.com/pricing)
