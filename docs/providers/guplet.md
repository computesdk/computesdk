---
description: Run guplet Firecracker microVMs with the direct ComputeSDK adapter.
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

# guplet

Run commands in a [guplet](https://guplet.com) Firecracker microVM using the direct ComputeSDK adapter. The adapter uses the official `guplet-sdk` client for commands, files and lifecycle operations.

## Quick start

Use Node.js 22 or later. Create a team API key in the [guplet console](https://console.guplet.com) and set `GUPLET_API_KEY` in your server environment.

```sh
npm install @computesdk/guplet
```

```typescript
import { guplet } from '@computesdk/guplet';

const provider = guplet();
const sandbox = await provider.instances.create({ timeout: 600_000 });
try {
  await sandbox.filesystem.writeFile('/tmp/message', 'Hello from guplet');
  const result = await sandbox.runCommand('cat /tmp/message');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

## Configuration

| Provider option | Behavior |
| --- | --- |
| `apiKey` | Overrides `GUPLET_API_KEY`. The native SDK also reads `GUPLET_TOKEN` or `GUPLET_API_KEY_FILE`. |
| `timeout` | Absolute lifetime in milliseconds. Defaults to 24 hours. The minimum is 60 seconds. |
| `lifetimePlan` | Declares a plan for lifetime matching. Dev and legacy Developer allow 24 hours, Pro 30 days, Growth 60 days and Scale 90 days. Use lowercase plan names. |
| `egressAllow` | List of allowed domains. Outbound internet is blocked by default. |

## Working with a gup

- Creation defaults to the `toolbox` image at size `s`. Pass `templateId` for a different image or team template. Use `size` for a guplet size, or `sizeClass` for standard `xs`, `md` or `lg` (guplet `xs`, `m` or `l`). Pass environment variables in `envs`.
- To restore an existing snapshot, provide its name as `snapshotId` and its source image as `templateId`. A memory snapshot keeps its original size. Supply a size for a disk-only snapshot.
- Commands support `cwd`, `env`, `onStdout` and `onStderr`. Foreground timeouts use milliseconds, default to five minutes and allow up to one hour. A timed-out command returns exit code 124. Background launches return the process ID in stdout.
- `pause()` keeps memory and disk. Use `resume()` to continue. The idle lease can pause a gup, while the absolute deadline deletes it even when paused. Use `extendLifetime(ms)` to move that deadline.
- `getUrl({ port })` returns an authenticated HTTPS endpoint without credentials. Send the gup's port token in the `X-Gup-Token` header. Public URLs are unsupported.

See the [guplet API reference](https://console.guplet.com/docs) for account limits, network rules and billing.
