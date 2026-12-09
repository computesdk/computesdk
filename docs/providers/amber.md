---
description: >-
  Amber Level 0 provider for ComputeSDK, with hardware-isolated microVMs,
  verified direct transport, native fork, and integrity-checked file copies.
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
- **Networking:** the default non-public network still permits the Amber model gateway. Request `egress: 'public'` for public egress. `egress: 'none'` is rejected because it would overstate the isolation available.
- **Files:** reads and writes use native `amber-frames` copy streams and verify both byte count and SHA-256. Writes create missing parent directories.
- **Background work:** `background: true` uses Amber's native detached command support.
- **Leases:** sandboxes default to one hour, may be made persistent with `ttlSeconds: null`, and support `extendLifetime(ms)`.
- **Fork:** use `sandbox.getInstance<AmberSandbox>().fork()` for a live copy-on-write child. A sandbox ID passed as `snapshotId` also forks it, but the provider does not advertise an independent snapshot resource. Forks inherit the parent's network mode, so `snapshotId` cannot be combined with `network` or `egress` overrides.
- **URLs:** preview URLs are not exposed through the Level 0 adapter.

See the [package README](https://github.com/computesdk/computesdk/tree/main/packages/amber) for configuration precedence and the complete behavior notes.
