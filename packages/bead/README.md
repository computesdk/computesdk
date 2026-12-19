# @computesdk/bead

bead provider for ComputeSDK: E2B-compatible Firecracker microVMs with standard sizes, streaming commands, filesystem access, pause/resume, snapshots and per-port preview URLs.

[bead](https://bead.run) serves E2B's API. This provider wraps the `e2b` npm SDK and points every call at bead: control calls always go to `https://api.bead.run`, and commands and files to each machine's own domain from the create or connect answer.

bead runs in the EU (Falkenstein, Germany). A US region is planned.

## Installation

```bash
npm install @computesdk/bead
```

## Setup

1. Install the bead CLI and create an organization key: `curl -fsSL https://dl.bead.run/install.sh | sh`, then `bead enroll`. It writes the key to `~/.config/bead/org.key` and prints the organization ID.
2. Set the environment variable:

```bash
export BEAD_API_KEY="$(cat ~/.config/bead/org.key)"
```

The key comes only from `apiKey` or `BEAD_API_KEY`, so the same process can use `@computesdk/e2b` for E2B and this provider for bead. The provider refuses to run while `E2B_SANDBOX_URL` is set, because the `e2b` SDK would send bead's command and file traffic there.

## Quick Start

```typescript
import { compute } from 'computesdk';
import { bead } from '@computesdk/bead';

compute.setConfig({
  provider: bead({ apiKey: process.env.BEAD_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.destroy();
```

Nested KVM is an explicit opt-in. Configure `bead({ nestedKvm: true })` or
`bead({ nestedKvm: false })`, independently of `user`. Omit it to inherit the
template or snapshot's capability.

```typescript
compute.setConfig({ provider: bead({ nestedKvm: true, user: 'root' }) });
const nested = await compute.instances.create();
```

With explicit nested KVM, bead accepts template/snapshot, metadata, environment, CPU, timeout,
internet, idempotency and request controls. IAM, MCP, network rules, volumes and
lifecycle options are refused before allocation.

## Configuration

```typescript
interface BeadConfig {
  /** bead organization API key. Falls back to BEAD_API_KEY. */
  apiKey?: string;
  /** Deployment domain, default 'bead.run' (the API is https://api.<domain>). */
  domain?: string;
  /** Machine lifetime in milliseconds (default 300000) */
  timeout?: number;
  /** Guest user for commands, processes and filesystem operations. Defaults to the sandbox user. */
  user?: 'root' | 'user';
  nestedKvm?: boolean;
}
```

## Features

- **Command execution**: exit codes, env and cwd per command; a non-zero exit is returned, not thrown; `background: true` starts a command and returns at once
- **Streaming**: `onStdout` / `onStderr` receive output as envd delivers it
- **Processes**: `startProcess` returns a handle with stdin, status, wait and kill; a timeout or kill signals the whole process group
- **Filesystem**: read, write, list, mkdir, exists, remove
- **Pause/resume**: pause keeps memory and the filesystem; `resume()` reconnects
- **Lifetime**: 300,000 ms by default (`timeout`); `instance.extendLifetime(ms)` moves the machine's current end (`getInfo().endAt`) `ms` later. No maximum is declared
- **Snapshots**: capture a running machine (disk and memory; it keeps running), list and delete them, and start new machines from them (below)
- **Preview URLs**: `getUrl({ port })` returns the port's preview URL (below); `protocol: 'wss'` gives the same URL with that scheme
- **Standard sizes**: `sizeClass` picks a bead machine size

### Preview URLs

bead has no unauthenticated public URLs. `getUrl({ port })` asks the API for the port's preview URL, `https://<port>-<instanceId>.<domain>/?bead_preview=<token>`. The URL carries the port's capability, so a client can call it without the `e2b-traffic-access-token` header; treat it as a secret. The server must listen on `127.0.0.1` or `0.0.0.0`.

### Snapshots and templates

```typescript
const provider = bead({ apiKey: process.env.BEAD_API_KEY });
const sandbox = await provider.sandbox.create();
const snapshot = await provider.snapshot.create(sandbox.sandboxId, { name: 'deps-installed' });
const copy = await provider.sandbox.create({ snapshotId: snapshot.id });
```

`snapshot.create` uses bead's `/snapshots` API and returns once the snapshot can be restored on its host. `templateId` (or `snapshotId`) takes a bead snapshot ID or a snapshot name; a name resolves to the newest capture with that name once it is `ready` (published), so a just-captured name can answer 404 for about a minute. `base` is the default image.

## Standard sizes

Without `sizeClass` a machine gets bead's default size, `small` (2 vCPU / 4 GiB).

| `sizeClass` | bead size | vCPU | Memory | Disk |
| --- | --- | ---: | ---: | ---: |
| `xs`, `sm` | `xs` | 1 | 2 GiB | 20 GiB |
| `md` | `small` | 2 | 4 GiB | 40 GiB |
| `lg` | `medium` | 4 | 8 GiB | 40 GiB |
| `xl` | `large` | 8 | 16 GiB | 80 GiB |
| `2xl` | `xlarge` | 16 | 32 GiB | 160 GiB |

`3xl` is `unsupported`. The size is sent as E2B's `cpuCount`, so `sizeClass` cannot be combined with a native `cpuCount` or `memoryMB` (`conflict`), and a snapshot keeps the size it was taken at (`templateId`/`snapshotId` with `sizeClass` is `unsupported`).

## Not yet wired in this adapter

bead supports these; this package does not wire them yet:

- Template builds (`template.create` / `list` / `delete`): start from a snapshot ID or name instead (above).
