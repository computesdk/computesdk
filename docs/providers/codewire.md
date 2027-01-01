---
description: >-
  Use Codewire with ComputeSDK to run hardware-isolated Cloud Hypervisor VM
  and gVisor sandboxes with memory-preserving pause/resume, live snapshots,
  and filesystem APIs.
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

# Codewire

Codewire provider for ComputeSDK — isolated Cloud Hypervisor VM (`standard`) and `gvisor` sandboxes.

## Lifecycle

`pause()` and `resume()` preserve VM memory, running processes, and filesystem state.

Snapshots capture running `standard` VMs live via Cloud Hypervisor `vm.snapshot` without stopping the source sandbox, preserving whole-rootfs state, `/workspace`, `/tmp`, and live VM memory/processes. Restore or fork any number of clones with `snapshotId`.

Streaming `runCommand({ onStdout, onStderr })` and interactive background processes (`startProcess`) run natively over Codewire's streaming exec and durable session APIs.

Templates (`compute.template.create`, `list`, `delete`) map to Codewire organization presets and can be booted via `create({ templateId })`.

**Lifetime:** sandboxes get a one-hour TTL unless you set `timeout` (or `defaultTtlSeconds`). There is no fixed maximum. `extendLifetime(ms)` moves the current deadline `ms` later by adding `ms` to the TTL (in whole seconds, at least 60, in calls of at most 24 hours); a sandbox without a TTL is left as it is. `getExpiresAt()` reads `shutdown_at` fresh, `null` when there is no deadline.

## Standard sizes

`create({ sizeClass })` maps ComputeSDK size classes to Codewire VM shapes (`120 GiB` disk across all standard sizes):

| `sizeClass` | Status | Resolved shape |
| --- | --- | --- |
| `xs` | supported | 1 vCPU / 1024 MiB / 120 GiB disk |
| `sm` | supported | 1 vCPU / 2048 MiB / 120 GiB disk |
| `md` | supported | 2 vCPU / 4096 MiB / 120 GiB disk |
| `lg` | supported | 4 vCPU / 8192 MiB / 120 GiB disk |
| `xl` | supported | 8 vCPU / 16384 MiB / 120 GiB disk |
| `2xl` | supported | 16 vCPU / 32768 MiB / 120 GiB disk |
| `3xl` | unsupported | — |

## Installation & Setup

```bash
npm install @computesdk/codewire
```

Add your Codewire API key to a `.env` file:

```bash
CODEWIRE_API_KEY=cw_...
# Optional:
# CODEWIRE_ORGANIZATION_ID=your_org_id
# CODEWIRE_API_URL=https://codewire.sh
```

## Usage

```typescript
import { codewire } from '@computesdk/codewire';

const compute = codewire({
  apiKey: process.env.CODEWIRE_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Codewire!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface CodewireConfig {
  /** Codewire API key (`cw_...`). Falls back to `CODEWIRE_API_KEY`. */
  apiKey?: string;
  /** Codewire organization ID. Falls back to `CODEWIRE_ORGANIZATION_ID` / `CODEWIRE_ORG_ID`, or auto-discovered from the API key. */
  organizationId?: string;
  /** Codewire API base URL. Falls back to `CODEWIRE_API_URL` / `CODEWIRE_SERVER_URL` / `https://codewire.sh`. */
  apiUrl?: string;
  /** Default isolation tier (`standard` Cloud Hypervisor VM or `gvisor`). Defaults to `standard`. */
  isolationTier?: 'standard' | 'gvisor' | 'confidential';
  /** Default sandbox TTL in seconds. Defaults to `3600`. */
  defaultTtlSeconds?: number;
  /** Default workspace CPU millicores when not overridden per-create. */
  cpuMillicores?: number;
  /** Default workspace memory in MiB when not overridden per-create. */
  memoryMiB?: number;
  /** Default workspace disk in GiB when not overridden per-create. */
  diskGiB?: number;
  /** Per-request HTTP timeout in milliseconds. Defaults to `120_000`. */
  timeout?: number;
}
```
