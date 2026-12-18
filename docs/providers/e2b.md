---
description: >-
  Set up the E2B provider for ComputeSDK, configure your API key, and create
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

# E2B

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/e2b/" %}

E2B provider for ComputeSDK

## Start with the router

The fastest way to try E2B is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create e2b
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to E2B. You do not need a local E2B SDK. If you already have the CLI, run `compute new e2b` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own E2B key.

To call E2B directly from your own code with your own credentials, use the adapter package below.

## Sizes and lifecycle

`sizeClass` supports `sm`, `md`, `lg`, and `xl` through per-size team templates, not per-create CPU overrides. Run [Provider Setup](../../ADD-PROVIDER.md#provider-setup) for `e2b` first. The default names are `csdk-node22-1cpu-2gb`, `csdk-node22-2cpu-4gb`, `csdk-node22-4cpu-8gb`, and `csdk-node22-8cpu-16gb`; `sizeTemplates` config overrides tier names. Do not pass `templateId`, `snapshotId`, or `sandboxId` with `sizeClass`. Missing mapped templates fail at create time with setup guidance; see [Sandbox sizes](../reference/sizes.md).

Every size reports the team's disk as `diskMiB`. E2B sets disk by plan, not by template CPU or memory: 10 GiB free on Hobby and 20 GiB on Pro and Enterprise ([E2B template quickstart](https://docs.e2b.dev/template/quickstart)). The adapter declares 10 GiB (`E2B_DEFAULT_DISK_MIB`), which every team gets at least; pass `diskMiB: 20480` for a Pro or Enterprise team. A Pro team measured 21.4 GiB of filesystem with 19.98 GiB free at every size from `sm` to `xl`. The `diskSizeMB` that E2B's template API reports is the block device, which is larger than the usable filesystem, so it is not used as the declared disk.

`pause()`/`resume()` preserve memory and processes. Snapshots preserve memory and the rootfs; capture briefly pauses the source, then keeps it running. Restore with `instances.create({ snapshotId })`. Create-time `timeout` defaults to 300,000 ms (config or per-create options can override it); command timeouts are separate.

**Lifetime:** 300,000 ms by default. The declared maximum is Hobby's 1 hour (`maxMs: 3_600_000`), with Pro's 24 hours in `maxMsByPlan`, as the e2b SDK documents them; set `lifetimePlan: 'pro'` (or `maxLifetimeMs` for an Enterprise limit) to declare your plan's. A `timeout` is sent as given, never capped; E2B rejects one above the account's limit. `instance.extendLifetime(ms)` moves the sandbox's current end (`getInfo().endAt`) `ms` later. `getExpiresAt()` reads `endAt` fresh, `null` when there is no deadline.

## Installation & Setup

```bash
npm install @computesdk/e2b
```

Add your E2B credentials to a `.env` file:

```bash
E2B_API_KEY=your_e2b_api_key
```

Use a key issued by your deployment. Compatible backends can use their own key format; a key is still required to create a sandbox.

## Usage

```typescript
import { e2b } from '@computesdk/e2b';

const compute = e2b({
  apiKey: process.env.E2B_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from E2B!"');
console.log(result.stdout); // "Hello from E2B!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

Configure the deployment on `e2b(...)`, not separately on each sandbox. An explicit `apiUrl` takes precedence over the URL derived from `domain`; both take precedence over environment defaults. Conflicting create-time endpoint overrides are rejected. Use a second provider for another deployment. The adapter requires `e2b` 2.40.0 or later in the 2.x series, which does not read `E2B_ACCESS_TOKEN`; configure the API key for the intended deployment instead.

```typescript
interface E2BConfig {
  /** E2B API key - if not provided, will use E2B_API_KEY env var */
  apiKey?: string;
  /** Sandbox deployment domain; derives https://api.<domain> unless apiUrl is set. */
  domain?: string;
  /** Explicit control-plane URL for provider-managed operations. */
  apiUrl?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
}
```
