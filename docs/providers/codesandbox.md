---
description: >-
  Install and use the CodeSandbox provider for ComputeSDK to create sandboxes
  and run commands in CodeSandbox environments.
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
tags:
  - tag: benchmarked
    primary: true
---

# CodeSandbox

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/codesandbox/" %}

CodeSandbox provider for ComputeSDK - Execute code in CodeSandbox development environments.

## Start with the router

The fastest way to try CodeSandbox is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create codesandbox
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to CodeSandbox. You do not need a local CodeSandbox SDK. If you already have the CLI, run `compute new codesandbox` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own CodeSandbox key.

To call CodeSandbox directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

`pause()`/`resume()` preserve memory and processes. Snapshot capabilities declare `scope: 'rootfs'`, `memory: true`, `source: 'kept'`, `fork: true`, and `readiness: 'immediate'`. A snapshot can restore into multiple independent instances using `snapshotId`; capture keeps the source running. See [snapshot cleanup](../reference/compute.md#restore-and-fork).

## Standard sizes

`sizeClass` boots a native CodeSandbox VM tier (`vmTier`). vCPU picks the size, and each size maps to the smallest tier in it:

| `sizeClass` | VM tier | Listed shape |
| --- | --- | --- |
| `xs` | Pico | 1 vCPU / 2 GiB |
| `sm` | Pico | 1 vCPU / 2 GiB |
| `md` | Nano | 2 vCPU / 4 GiB |
| `lg` | Micro | 4 vCPU / 8 GiB |
| `xl` | Small | 8 vCPU / 16 GiB |
| `2xl` | Medium | 16 vCPU / 32 GiB, size template `csdk@csdk-node22-16cpu-32gb` |
| `3xl` | Large | 32 vCPU / 64 GiB, size template `csdk@csdk-node22-32cpu-64gb` |

`xs` boots Pico, the smallest tier, and `sizing.resolved` reports its 2 GiB. Every tier reports 20 GB of disk, the storage CodeSandbox's [pricing](https://codesandbox.io/pricing) lists per VM on every plan. XLarge (64 vCPU / 128 GiB) is never used: Large already serves `3xl`.

CodeSandbox applies a tier above Small to the core count only unless the sandbox forks a template built at that tier, so `2xl` and `3xl` boot a size template. Build them once per workspace, then override the names with `sizeTemplates` if yours differ:

```bash
npx @codesandbox/sdk build ./template --vm-tier Medium --alias csdk@csdk-node22-16cpu-32gb
npx @codesandbox/sdk build ./template --vm-tier Large --alias csdk@csdk-node22-32cpu-64gb
```

`sm`–`xl` also apply to forks of your own `templateId` or a `snapshotId` restore; CodeSandbox does not downsize below the tier a template was built at. `2xl`/`3xl` cannot be combined with `templateId` or `snapshotId`. `sizeClass` cannot be combined with a native `vmTier`. Storage is set by the CodeSandbox subscription, not the tier. See [Sandbox sizes](../reference/sizes.md).

## Installation & Setup

```bash
npm install @computesdk/codesandbox
```

Add your CodeSandbox credentials to a `.env` file:

```bash
CSB_API_KEY=your_codesandbox_api_key
```

## Usage

```typescript
import { codesandbox } from '@computesdk/codesandbox';

const compute = codesandbox({
  apiKey: process.env.CSB_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from CodeSandbox!"');
console.log(result.stdout); // "Hello from CodeSandbox!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface CodesandboxConfig {
  /** CodeSandbox API key - if not provided, will fallback to CSB_API_KEY environment variable */
  apiKey?: string;
  /** Template to use for new sandboxes */
  templateId?: string;
  /** Default runtime environment, e.g. 'node', 'python' */
  runtime?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Template id or `namespace@alias` per standard size (2xl, 3xl) */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
}
```
