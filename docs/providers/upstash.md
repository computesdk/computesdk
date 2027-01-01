---
description: >-
  Set up the Upstash provider for ComputeSDK, configure your API key, and create
  default or ephemeral boxes to run commands.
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

# Upstash

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/upstash/" %}

Upstash provider for ComputeSDK

## Start with the router

The fastest way to try Upstash is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create upstash
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Upstash. You do not need a local Upstash SDK. If you already have the CLI, run `compute new upstash` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Upstash key.

To call Upstash directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

Create a persistent Box with `{ ephemeral: false }` to use `pause()`/`resume()`. These preserve the filesystem, not memory or running processes. Snapshot capabilities likewise declare rootfs-only capture with the source kept. EphemeralBox is not a pausable persistent Box.

## Installation & Setup

```bash
npm install @computesdk/upstash
```

Add your Upstash credentials to a `.env` file:

```bash
UPSTASH_BOX_API_KEY=your_upstash_box_api_key
```

## Usage

```typescript
import { upstash } from '@computesdk/upstash';

const compute = upstash({
  apiKey: process.env.UPSTASH_BOX_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Upstash!"');
console.log(result.stdout); // "Hello from Upstash!"

// Clean up
await sandbox.destroy();
```

## Standard sizes

`sizeClass` picks an Upstash Box `size` tier. It works on every create path (new box, snapshot restore, ephemeral box and ephemeral restore):

| `sizeClass` | Box `size` | Listed shape (vCPU / RAM / disk) |
| --- | --- | --- |
| `md` | `small` | 2 / 4 GB / 10 GB |
| `lg` | `medium` | 4 / 8 GB / 20 GB |
| `xl` | `large` | 8 / 16 GB / 30 GB |

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'lg' }); // Box size 'medium'
console.log(sandbox.sizing?.resolved); // { vcpus: 4, memoryMiB: 8192, diskMiB: 20480 }
```

`xs` and `sm` are `unsupported` (the smallest Box is 2 vCPU / 4 GB), and so are `2xl` and `3xl` (the largest Box is 8 vCPU / 16 GB). Disk is fixed by the tier and cannot be chosen. Do not combine `sizeClass` with the native `size` option; that is a `conflict`. Without `sizeClass`, Upstash boots its default `small` Box. See [Sandbox sizes](../reference/sizes.md).

## Box Types

Upstash supports two box variants:

* **Default Box** — Full sandbox with filesystem, shell, snapshots, and preview URLs. Best for persistent or long-running work.
* **Ephemeral Box** _(optional)_ — Lightweight, instant-ready box with code execution and filesystem only. No preview URLs. Best for short-lived, one-off tasks.

A create `timeout` sets an ephemeral box's `ttl`, after which Upstash deletes it: rounded up to whole seconds, at most 3 days (the default when unset). A default box takes no lifetime, so the create `timeout` does not apply to it.

For more details, see the [Upstash Box documentation](https://upstash.com/docs/box/overall/quickstart).

```typescript
// Default box
const sandbox = await compute.instances.create();

// Ephemeral box
const sandbox = await compute.instances.create({ ephemeral: true });
```

### Configuration Options

```typescript
interface UpstashConfig {
  /** Upstash Box API key - if not provided, will use UPSTASH_BOX_API_KEY env var */
  apiKey?: string;
  /** Default runtime environment (e.g. 'node', 'python') */
  runtime?: string;
  /** Upstash SDK request timeout in milliseconds (the SDK's default: 600000) */
  timeout?: number;
}
```
