---
description: >-
  Set up the Runloop provider for ComputeSDK, configure your API key, and create
  sandboxes to run commands.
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

# Runloop

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/runloop/" %}

Runloop provider for ComputeSDK

## Start with the router

The fastest way to try Runloop is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create runloop
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Runloop. You do not need a local Runloop SDK. If you already have the CLI, run `compute new runloop` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Runloop key.

To call Runloop directly from your own code with your own credentials, use the adapter package below.

## Installation & Setup

```bash
npm install @computesdk/runloop
```

Add your Runloop credentials to a `.env` file:

```bash
RUNLOOP_API_KEY=your_runloop_api_key
```

## Usage

```typescript
import { runloop } from '@computesdk/runloop';

const compute = runloop({
  apiKey: process.env.RUNLOOP_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Runloop!"');
console.log(result.stdout); // "Hello from Runloop!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface RunloopConfig {
  /** Runloop API key - if not provided, will use RUNLOOP_API_KEY env var */
  apiKey?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
}
```

## Lifetime

Create `timeout` becomes the devbox's `keep_alive_time_seconds`, after which Runloop shuts it down: 30 minutes when unset, 48 hours at most. It cannot be lengthened later, so `extendLifetime` is not available.

## Standard sizes

`instances.create({ sizeClass: 'md' })` sets CPU, memory, and disk using Runloop's `CUSTOM_SIZE` launch parameters. The same fields are sent when creating a Devbox from a blueprint or disk snapshot.

| `sizeClass` | vCPU | Memory (MiB) | Disk (MiB) |
| --- | ---: | ---: | ---: |
| `sm` | 1 | 2048 | 4096 |
| `md` | 2 | 4096 | 8192 |
| `lg` | 4 | 8192 | 16384 |
| `xl` | 8 | 16384 | 16384 |
| `2xl` | 16 | 32768 | 16384 |

`xs` boots a custom 1 vCPU / 2 GiB Devbox, since custom sizes need at least 2 GiB per vCPU (vCPU picks the size; the extra RAM is recorded in `sizing.resolved`). `3xl` exceeds Runloop's custom limits of 16 vCPUs and 64 GiB of RAM. [Runloop sizing guide](https://docs.runloop.ai/docs/devboxes/configuration/sizes)

Omit `sizeClass` when supplying native `launch_parameters`.
