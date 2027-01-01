---
description: >-
  Promigence provider for ComputeSDK - production-grade sandboxes for AI agents,
  with filesystem and streaming output.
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

# Promigence

[Promigence](https://www.promigence.ai) provider for ComputeSDK - production-grade sandboxes for AI agents, with filesystem and streaming output, and a spend cap on every sandbox.

## Start with the router

The fastest way to try Promigence is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create promigence
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Promigence. You do not need a local Promigence SDK. If you already have the CLI, run `compute new promigence` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Promigence key.

To call Promigence directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

`pause()`/`resume()` preserve memory. `snapshot.create()` now captures a running sandbox's rootfs and memory while keeping the source running, and reports ended background execs in `metadata.backgroundExecsKilled`. This exception matters even though `capabilities.memory` is `true`: do not assume every background exec survives capture. Restore with `snapshotId`.

Lifetime: a sandbox's `timeout` counts running time (paused time doesn't count). Without one, your account's default applies, and no sandbox runs past your account's session limit (`me().limits.max_session_s`). The declared maximum is the hour every account gets; set `lifetimePlan: 'dedicated'` to declare Dedicated's 24 hours. A `timeout` is sent as given either way. `extendLifetime(ms)` adds `ms` to the sandbox's current timeout, so its deadline moves `ms` later; Promigence rejects one past the session limit. `getExpiresAt()` returns the current deadline, read fresh (`null` when there is none).

## Installation & Setup

```bash
npm install @computesdk/promigence
```

The package needs Node.js 20 or later.

Add your Promigence API key to a `.env` file:

```bash
PROMIGENCE_API_KEY=prom_api_...
```

To get a key, sign up with the Promigence CLI: `npm install -g promigence`, then `promigence signup` (or `promigence login` for an account you already have). The CLI stores the key on your machine, and the provider uses it when `PROMIGENCE_API_KEY` is not set.

Two more variables are optional. `PROMIGENCE_SPEND_CAP` is the most one sandbox may spend, in US dollars; unset, your organization's default cap applies. `PROMIGENCE_API_URL` picks the API to use.

## Usage

```typescript
import { promigence } from '@computesdk/promigence';

const compute = promigence({
  apiKey: process.env.PROMIGENCE_API_KEY,
});

// Create a sandbox from the built-in base snapshot
// (pass { templateId: '<snapshot id or alias>' } to start from one you built)
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Promigence!"');
console.log(result.stdout); // "Hello from Promigence!"

// Stream a command's output while it runs
await sandbox.runCommand('for i in 1 2 3; do echo "step $i"; sleep 1; done', {
  onStdout: (text) => process.stdout.write(text),
});

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');
const content = await sandbox.filesystem.readFile('/tmp/hello.py');
console.log(content);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface PromigenceConfig {
  /** Promigence API key - if not provided, will use PROMIGENCE_API_KEY, then the key `promigence login` stored */
  apiKey?: string;
  /** Promigence API URL - if not provided, will use PROMIGENCE_API_URL, then the default Promigence API */
  apiUrl?: string;
  /** The most one sandbox may spend, in US dollars - if not provided, will use PROMIGENCE_SPEND_CAP, then your organization's default cap */
  spendCap?: number;
  /** The snapshot create() starts from when it names none (id, alias or alias@commit); default: the built-in base snapshot */
  snapshot?: string;
  /** Sandbox lifetime in milliseconds when create() sets none; also the bound on a command that sets none */
  timeout?: number;
  /** Size of a sandbox created from an image: 'xsmall', 'small', 'small-6', 'medium', 'large-16', 'large', 'xlarge' or '2xlarge' */
  tier?: string;
  /** 'start' (the default) or 'compute' (long, memory-heavy jobs on the larger tiers) */
  optimizeFor?: 'start' | 'compute';
  /** A client from @promigence/sdk to use instead of one built from apiKey and apiUrl */
  client?: PromigenceClient;
  /** Snapshot to boot per standard sizeClass when create() names no image or snapshot; default: the csdk-node22-* snapshots */
  sizeSnapshots?: Partial<Record<'xs' | 'sm' | 'md' | 'lg' | 'xl' | '2xl' | '3xl', string>>;
  /** 'pay-as-you-go' or 'dedicated': declares that plan's maximum lifetime */
  lifetimePlan?: 'pay-as-you-go' | 'dedicated';
}
```

### Create options

`templateId` or `snapshotId` picks the snapshot to start from: its id, its alias, `alias@commit`, or the name of a Promigence template (`promigence templates` lists them). Pass `image` instead to start from a container image, such as `python:3.12` or `name@sha256:...`. The first `create()` from an image builds its snapshot, billed per second while it builds, and later ones reuse it; with `image`, `tier` sets the size and `registrySecret` names a stored secret that holds the registry credentials.

`create()` also takes `timeout`, `envs`, `metadata` (labels), `spendCap` and `optimizeFor`. Set `allowInternetAccess: false` for no network access, or `allowHosts: [...]` to reach only those destinations.

## Standard sizes

`create({ sizeClass })` picks the Promigence tier for a [standard size](../reference/sizes.md). Promigence lists eight tiers on its [pricing page](https://www.promigence.ai/pricing) and each tier's disk in [templates.json](https://www.promigence.ai/templates.json); each standard size gets the smallest tier that is that size:

| sizeClass | Tier | Promigence shape |
|---|---|---|
| `xs` | `xsmall` | 1 vCPU, 1 GiB, 10 GiB disk |
| `md` | `small` | 2 vCPU, 4 GiB, 10 GiB disk |
| `lg` | `medium` | 4 vCPU, 16 GiB, 20 GiB disk |
| `xl` | `large-16` | 8 vCPU, 16 GiB, 40 GiB disk |
| `2xl` | `xlarge` | 16 vCPU, 32 GiB, 80 GiB disk |
| `3xl` | `2xlarge` | 32 vCPU, 64 GiB, 160 GiB disk |

`sm` (1 vCPU, 2 GiB) is `unsupported`: the only 1-vCPU tier, `xsmall`, has 1 GiB. `small-6` (2 vCPU, 6 GiB) and `large` (8 vCPU, 32 GiB) are not a standard size's smallest tier; pass `tier` without `sizeClass` to use them.

A tier is chosen only when a sandbox is built from an image. With `image`, `sizeClass` builds it at the tier above. Without `image` or a snapshot, `md` starts the built-in base snapshot, which is `small`, and every other size boots a snapshot of `node:22` built at its tier: `csdk-node22-1cpu-1gb` (xs), `csdk-node22-4cpu-16gb` (lg), `csdk-node22-8cpu-16gb` (xl), `csdk-node22-16cpu-32gb` (2xl) and `csdk-node22-32cpu-64gb` (3xl). A snapshot belongs to one organization, so build them in each account with `node scripts/provider-setup.mjs promigence` (add `--verify` to boot each one and check its CPUs and memory). Set `sizeSnapshots` to boot other snapshots per size; an empty name makes that size `requires-build`. A snapshot keeps the tier it was built at, so `sizeClass` with `templateId`, `snapshotId` or the `snapshot` config is `unsupported`. `sizeClass` together with `tier` (or a CPU or memory field) throws `InstanceSizeError` with code `conflict`.

```typescript
const sandbox = await compute.instances.create({ image: 'python:3.12', sizeClass: 'lg' }); // tier 'medium' (4 vCPU, 16 GiB)
```

## Supported features

Commands take `cwd`, `env`, `timeout` and `background`, and a non-zero exit comes back as the result's `exitCode`. With `onStdout` or `onStderr`, output streams while the command runs; a command that outruns its `timeout` is stopped and reported with exit code 124.

The filesystem API covers reading, writing and listing files, creating directories, checking a path and removing it. `create`, `getById`, `list` (every sandbox that has not ended) and `destroy` manage sandboxes, and `snapshot.list()` / `snapshot.delete(id)` manage snapshots. `sandbox.getInstance()` returns the `Sandbox` from `@promigence/sdk`, its client and the provider config, for what the SDK offers beyond the ComputeSDK interface.

Errors from Promigence keep the SDK's `code` and `fix` (what to do next). Every code is listed at [promigence.ai/docs/errors](https://www.promigence.ai/docs/errors).

## Limitations

- There are no preview URLs yet, so `getUrl()` throws. To reach a server in the sandbox, call it from a command in the same sandbox, for example with `curl`.
- `snapshot.create()` captures the running sandbox but ends background execs; inspect `metadata.backgroundExecsKilled` before treating it as a process-preserving fork.
- Templates are snapshots here: the `template` methods throw, and `templateId` names a snapshot.
- The output of a `background: true` command is not collected.
- CPU and memory fields on `create()` are ignored, because a sandbox has its snapshot's size; use `tier` or `sizeClass` with `image`.
