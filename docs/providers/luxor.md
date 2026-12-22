---
description: >-
  Luxor provider for ComputeSDK - microVM sandboxes with native
  filesystem, preview URLs, snapshots, and SSH.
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

# Luxor

Luxor provider for ComputeSDK - microVM sandboxes with native filesystem, preview URLs, snapshots, and SSH. Tenki Cloud is now Luxor. The old `@computesdk/tenki` package is deprecated and re-exports this provider with its original `tenki` provider id.

## Start with the router

The fastest way to try Luxor is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create luxor
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Luxor. You do not need a local Luxor SDK. If you already have the CLI, run `compute new luxor` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Luxor key.

To call Luxor directly from your own code with your own credentials, use the adapter package below.

## Standard sizes

`sizeClass` supports every standard size (`xs` through `3xl`) through per-create `cpuCores` / `memoryMb`, at the exact profile. Luxor accepts 1-128 cores and 128-524288 MiB (even) per create; Starter workspaces cap machines at 4 cores / 8 GB and Team at 16 cores / 64 GB, and Enterprise offers larger machines, so `2xl` needs Team or Enterprise and `3xl` needs Enterprise. `sm`, `md`, `lg` and `xl` also set the root disk (`diskSizeGb` 5, 10, 20 and 40 GiB, reported as `resolved.diskMiB`); `xs`, `2xl` and `3xl` keep the provider default (5 GiB, or the config `diskSizeGb`), which `resolved.diskMiB` reports. A per-create `diskSizeGb` wins over the size's disk. `sizeClass` overrides config `cpuCores` / `memoryMb`; passing `cpuCores` or `memoryMb` with it is a `conflict`. `templateId` (image) works with `sizeClass`; a `snapshotId` restore is `unknown`, because Luxor does not document restoring a memory snapshot at another size. See [Sandbox sizes](../reference/sizes.md).

## Lifecycle

`pause()`/`resume()` preserve memory and processes. Snapshot methods `create`/`list`/`delete` are exposed directly. Snapshots preserve rootfs and memory and keep the source; the adapter notes that Luxor empties `/tmp` on the source during capture. Keep durable state outside `/tmp` (the declared path is `/home/tenki`). Restore with `snapshotId`.

Lifetime: a session times out 30 minutes after creation unless you pass `timeout` (`defaultMs: 1800000`); Luxor caps no total, so no `maxMs`. At timeout a used session is paused rather than deleted. `extendLifetime(ms)` moves the session's deadline `ms` later, in `extend` calls of at most 24 hours each; a `sticky` session has no deadline and is left alone. `getExpiresAt()` returns the current deadline, read fresh (`null` when there is none).

## Installation & Setup

```bash
npm install @computesdk/luxor
```

Requires Node.js 20 or later (the Luxor Sandbox SDK's gRPC transport depends on it).

Add your Luxor credentials to a `.env` file:

```bash
LUXOR_API_KEY=lx_your_api_key
```

`LUXORAI_*` and `TENKI_*` variables remain accepted as fallbacks.

## Usage

```typescript
import { luxor } from '@computesdk/luxor';

const compute = luxor({
  apiKey: process.env.LUXOR_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Luxor!"');
console.log(result.stdout); // "Hello from Luxor!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface LuxorConfig {
  /** Luxor API key (lx_...; tk_... remains accepted). Falls back to LUXOR_API_KEY / LUXOR_AUTH_TOKEN, then LUXORAI_API_KEY / LUXORAI_AUTH_TOKEN, then TENKI_API_KEY / TENKI_AUTH_TOKEN. */
  apiKey?: string;
  /** API base URL. Falls back to LUXOR_API_ENDPOINT / LUXOR_API_URL, then LUXORAI_API_ENDPOINT / LUXORAI_API_URL, then TENKI_API_ENDPOINT / TENKI_API_URL, then the SDK default (https://api.luxor.ai). */
  baseUrl?: string;
  /** Workspace to create sandboxes in. Falls back to LUXOR_WORKSPACE_ID / LUXORAI_WORKSPACE_ID / TENKI_WORKSPACE_ID; workspace API keys infer it server-side. */
  workspaceId?: string;
  /** @deprecated Luxor no longer scopes sandboxes by project. */
  projectId?: string;
  /** Default runCommand timeout in milliseconds. */
  timeout?: number;
  /** Default sandbox resources applied at create() time. */
  cpuCores?: number;
  memoryMb?: number;
  diskSizeGb?: number;
  /** Guest account that commands and file calls act as, such as "root". Unset or empty keeps the image's default user. */
  user?: string;
}
```

### Supported Operations

| Method       | Supported | Notes                                                                                                                                     |
| ------------ | --------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `create`     | ✅         | Boots a microVM in the resolved workspace/project; accepts per-call `cpuCores`/`memoryMb`/`diskSizeGb` overrides.                         |
| `getById`    | ✅         | Resolves a session by id; returns null for unknown/invalid ids.                                                                           |
| `list`       | ✅         | Lists sessions for the API key.                                                                                                           |
| `destroy`    | ✅         | Closes the session (no-op if already gone).                                                                                               |
| `runCommand` | ✅         | Wrapped in `sh -lc` so pipes, globs, and env expansion work; supports `cwd`, `env`, `timeout`, `background`, and stdout/stderr streaming. |
| `getInfo`    | ✅         |                                                                                                                                           |
| `getUrl`     | ✅         | Exposes a port and returns its public preview URL (e.g. `https://<slug>.sb.tenki.sh`).                                                    |
| `filesystem` | ✅         | Native data-plane file API (`readFile`, `writeFile`, `mkdir`, `readdir`, `remove`); `exists` uses `test -e` for consistency.              |

### Notes

* Workspace API keys infer their workspace server-side. Set `workspaceId`, or `LUXOR_WORKSPACE_ID` / `LUXORAI_WORKSPACE_ID` / `TENKI_WORKSPACE_ID`, only when using trusted service credentials that require explicit scope.
* Set `user` (for example `luxor({ user: "root" })`) to run every command, background ones included, as that guest account, with its uid, groups, `HOME`, `USER` and `LOGNAME`. File calls then have exactly that account's permissions and reach any path it can, not only the workdir (`/home/tenki`). Commands still start in the workdir unless you pass `cwd`, so the account must be able to enter it (`root` always can). An unknown account, or a Luxor host or guest without support for it, fails the call instead of falling back to the default user.
* Background commands (`{ background: true }`) detach stdio automatically; a bare `&` would hold the exec output stream open.
* Snapshots and pause/resume are wired to the unified surface. Use `sandbox.getInstance()` for additional native SDK controls such as SSH, tunnels, and git.
