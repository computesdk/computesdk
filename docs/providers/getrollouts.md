---
description: >-
  getrollouts.dev provider for ComputeSDK - Firecracker microVM sandboxes with an
  E2B-compatible API, hosted in Switzerland, driven over one shared HTTP/2 connection.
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

# getrollouts

[getrollouts.dev](https://getrollouts.dev) provider for ComputeSDK - Firecracker microVM sandboxes with an E2B-compatible API, hosted in Switzerland.

The provider talks to the getrollouts.dev API directly over one shared HTTP/2 connection per process. Creating a sandbox and running a command are REST calls on `api.getrollouts.dev`, so many sandboxes share one TLS handshake.

## Installation & Setup

```bash
npm install @computesdk/getrollouts
```

Add your getrollouts.dev API key to a `.env` file:

```bash
GETROLLOUTS_API_KEY=your_getrollouts_api_key
```

## Usage

```typescript
import { getrollouts } from '@computesdk/getrollouts';

const compute = getrollouts({
  apiKey: process.env.GETROLLOUTS_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from getrollouts!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface GetrolloutsConfig {
  /** API key - if not provided, will use GETROLLOUTS_API_KEY env var */
  apiKey?: string;
  /** Platform domain - falls back to GETROLLOUTS_DOMAIN, then getrollouts.dev */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000) */
  timeout?: number;
  /** Template used when create() gets no templateId (default 'base') */
  templateId?: string;
  /** Template per standard sizeClass; a template fixes CPU and memory */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Account plan for the declared lifetime limit: 'trial' (1 h, the default) or 'paid' (24 h) */
  lifetimePlan?: 'trial' | 'paid';
}
```

## Lifecycle

`pause()`/`resume()` preserve memory, files and running processes; the sandbox keeps its ID. `extendLifetime(ms)` moves the sandbox's current end (`endAt`) `ms` later; `getExpiresAt()` reads `endAt` fresh, `null` when there is none. `getUrl({ port })` returns `https://<port>-<sandboxId>.getrollouts.dev`.

## Limitations

- Command output is returned when the command finishes; streaming callbacks receive it once at the end.
- One command may run for at most 600 seconds; use `background: true` for longer work.
- Creating a sandbox from a snapshot ID is not supported; use `pause()` and `resume()`.
- Node.js only (the client uses `node:http2`).
