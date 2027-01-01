---
description: >-
  BoxLite provider for ComputeSDK - hardware-isolated micro-VMs over the
  BoxLite REST API, with synchronous exec and lazy VM boot.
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

# BoxLite

[BoxLite](https://github.com/boxlite-ai/boxlite) provider for ComputeSDK — hardware-isolated micro-VMs ("boxes") you create and drive over the BoxLite REST API. A created box answers immediately and boots lazily on the first command, so time-to-first-command is what you wait for.

## Installation & Setup

```bash
npm install @computesdk/boxlite
```

Create an API key in the BoxLite dashboard and add it to a `.env` file:

```bash
BOXLITE_API_KEY=your_boxlite_api_key
```

## Usage

```typescript
import { boxlite } from '@computesdk/boxlite';

const compute = boxlite({
  apiKey: process.env.BOXLITE_API_KEY,
});

// Create a sandbox with 4 vCPU / 8 GiB
const sandbox = await compute.instances.create({ sizeClass: 'lg' });

try {
  // Run a command
  const result = await sandbox.runCommand('echo "Hello from BoxLite!"');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

### Configuration Options

```typescript
interface BoxLiteConfig {
  /** BoxLite API key - if not provided, will use BOXLITE_API_KEY env var */
  apiKey?: string;
  /** API base URL - if not provided, will use BOXLITE_API_URL env var, then https://api.boxlite.ai */
  baseUrl?: string;
  /** Default vCPUs for created boxes (default 1; BoxLite accepts 0.125-16) */
  cpus?: number;
  /** Default memory in MiB for created boxes (default 512; minimum 128) */
  memoryMib?: number;
  /** Default image (default 'node:22-alpine') */
  image?: string;
  /** Default command timeout in milliseconds (default 30000; the API accepts 0.1-300 s per command) */
  timeout?: number;
}
```

## Provider Notes

- **Lazy boot**: `create` returns once the box is admitted (`configured`); the VM initializes on the first `runCommand`. There is no separate start step unless you want one (`compute` calls are enough — the first command starts the box).
- **Sizing**: standard `sizeClass` values `xs`–`2xl` map directly onto box resources; `3xl` (32 vCPU) is beyond BoxLite's 16-vCPU cap. Free-form sizing works too: `cpus` (0.125–16) and `memoryMiB` (≥ 128).
- **Commands**: synchronous exec with bounded output capture (10 MiB per stream) and per-command timeouts up to 300 s; `background: true` detaches with `nohup`.
- **Filesystem**: served through command execution (`base64` transport, busybox-safe listings); a read whose base64-encoded output exceeds the capture limit (~7.5 MiB of raw file) throws — chunk large files instead.
- **Images**: any OCI reference; the default `node:22-alpine` ships a shell and Node so probes like `node -v` work immediately.
- **Routing**: multi-tenant deployments route under a per-credential prefix discovered automatically from `GET /v1/me`.
