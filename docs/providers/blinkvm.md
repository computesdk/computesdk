---
description: >-
  Run commands and manage files, preview URLs, pause/resume and snapshots in BlinkVM Linux microVM sandboxes with ComputeSDK.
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

# BlinkVM

Run commands and manage files in a [BlinkVM](https://blinkvm.dev) sandbox, a Linux microVM, with ComputeSDK.

## Installation & Setup

```bash
npm install computesdk @computesdk/blinkvm
```

Create an API key in the [BlinkVM console](https://app.blinkvm.dev) and add it to your environment:

```bash
export BLINK_SANDBOX_API_KEY=odr_...
```

The provider needs Node.js 22 or later.

## Usage

```typescript
import { compute } from 'computesdk';
import { blinkvm } from '@computesdk/blinkvm';

const client = compute({ provider: blinkvm({}) });
const sandbox = await client.instances.create({ timeout: 600_000 });

try {
  await sandbox.filesystem.writeFile('/tmp/hello.js', 'console.log("Hello from BlinkVM")');
  const { stdout, stderr, exitCode } = await sandbox.runCommand('node /tmp/hello.js');
  if (exitCode !== 0) throw new Error(stderr || `Node exited with code ${exitCode}`);
  console.log(stdout.trim());
} finally {
  await sandbox.destroy();
}
```

### Configuration Options

```typescript
interface BlinkVMConfig {
  /** API key; falls back to BLINK_SANDBOX_API_KEY, then BLINKVM_API_KEY */
  apiKey?: string;
  /** API base URL; defaults to https://api.blinkvm.dev */
  apiUrl?: string;
  /** Template every create boots from unless templateId is given */
  template?: string;
  /** Default sandbox lifetime in ms (5 minutes when unset) */
  timeout?: number;
  /** User that commands and file operations run as (the template's user when unset; `root` works) */
  user?: string;
}
```

### Create options

| Option | Maps to |
| --- | --- |
| `timeout` | The sandbox lifetime, counted from creation (at most 24 hours) |
| `templateId` | A BlinkVM template |
| `snapshotId` | A snapshot to start from |
| `envs`, `metadata` | Sandbox environment variables and metadata |
| `sizeClass` | `md` → `medium-x64` (2 vCPU / 8 GiB), `lg` → `large-x64` (4 vCPU / 16 GiB) |
| `size`, `cpuCount`, `memoryMB` | A native BlinkVM size, or the smallest size with that CPU and memory |
| `allowInternetAccess`, `network` | Outbound access: `false` blocks it; `network` takes allow and deny lists |
| `lifecycle` | `{ onTimeout: 'pause' }` pauses the sandbox at the end of its lifetime instead of deleting it |
| `idempotencyKey` | A retried create returns the first sandbox |
| `image` | An OCI image (`ubuntu:24.04`): the first create builds a BlinkVM template from it, pinned to its current digest (read from a public registry, or given as `name@sha256:...`), and later creates start from that template. Not with `templateId` or `snapshotId` |

`volumes` are refused.

## Behavior

- **Commands** run in bash and stream their output to `onStdout`/`onStderr`. A command without `cwd` starts in the home directory. A command has no deadline unless you pass `timeout`; one stopped by its timeout returns exit code 124.
- **Preview URLs** from `getUrl({ port })` are private: each carries a token. `public: true` is refused.
- **Pause and resume** keep files, memory and running processes. Paused time doesn't count toward the lifetime.
- **`extendLifetime(ms)`** sets the remaining lifetime to `ms` from now.
- **Snapshots** save the whole root filesystem and memory without stopping the source; one snapshot can start many sandboxes.
- **`getById`** resumes a paused sandbox so its handle can run commands. `list` doesn't resume anything.
