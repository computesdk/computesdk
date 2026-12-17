---
description: >-
  Amber Level 0 provider for ComputeSDK, with hardware-isolated microVMs,
  verified direct transport, snapshots, native fork, and integrity-checked file
  copies.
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

# Amber

[Amber Level 0](https://sandbox.agent.cloud) provides hardware-isolated microVM sandboxes for coding agents. The direct adapter verifies the site's signed placement before connecting to a sandbox, then verifies its TLS 1.3 Door certificate before sending credentials or request bytes.

## Installation and setup

```bash
npm install computesdk @computesdk/amber
amber login
```

You can also set `AMBER_API_KEY`. The adapter reads `~/.amber/key` when neither `apiKey` nor the environment variable is set.

## Usage

```typescript
import { amber } from '@computesdk/amber';

const compute = amber({ apiKey: process.env.AMBER_API_KEY });
const sandbox = await compute.instances.create({ sizeClass: 'sm' });

try {
  console.log((await sandbox.runCommand('node -v')).stdout);
  await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hello');
  console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));
} finally {
  await sandbox.destroy();
}
```

## Provider notes

- **Sizes:** `xs` and `sm` use Amber `mu`, `md` uses `s`, `lg` uses `m`, and `xl` uses `l`. Amber Level 0 does not offer `2xl` or `3xl` discrete shapes.
- **Networking:** the default non-public network still permits the Amber model gateway. Request `egress: 'public'` for public egress. Request `egress: 'none'` for no network at all: no route out, no DNS, and no model gateway.
- **Commands:** a timeout of 0 or less means no timeout. A command with no timeout runs until it ends. The adapter gives up a stream only when it sends nothing for 90 seconds.
- **Files:** reads and writes use native `amber-frames` copy streams and verify both byte count and SHA-256. A broken or silent read is tried again, up to 4 streams in all. Writes create missing parent directories. Relative paths resolve against `/home/agent`.
- **Background work:** `background: true` uses Amber's native detached command support.
- **Leases:** sandboxes default to one hour, may be made persistent with `ttlSeconds: null`, and support `extendLifetime(ms)`. `getExpiresAt()` reads the lease end (`expires_at`) fresh, `null` when there is no deadline.
- **Snapshots:** `compute.snapshot.create(id)` forks the sandbox's disk into a persistent, sleeping sandbox. `instances.create({ snapshotId })` restores it, as many times as you need, and it outlives its source. A restore keeps files on disk, but not running processes or the in-memory `/tmp`, `/run`, and `/dev/shm`. A snapshot has no lease, so delete it when you are done.
- **Fork:** use `sandbox.getInstance<AmberSandbox>().fork()` for a live copy-on-write child. Forks inherit the parent's network mode, so `snapshotId` cannot be combined with `network` or `egress` overrides.
- **URLs:** preview URLs are not exposed through the Level 0 adapter.

See the [package README](https://github.com/computesdk/computesdk/tree/main/packages/amber) for configuration precedence and the complete behavior notes.
