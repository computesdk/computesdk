---
description: >-
  Phron provider for ComputeSDK - Sandboxes and Devboxes through Phron's
  E2B-compatible API, with filesystem access, streaming commands, pause/resume
  and per-port URLs.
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

# Phron

[Phron](https://phron.net/products/sandboxes/) provider for ComputeSDK - Sandboxes and Devboxes with filesystem access, streaming commands, pause/resume and per-port URLs.

Phron serves an [E2B-compatible API](https://phron.net/docs/sandboxes/e2b/), so the adapter wraps the `e2b` SDK and points every call at Phron (`phronsandbox.com` by default).

## Installation & Setup

```bash
npm install computesdk @computesdk/phron
```

Add your Phron API key to a `.env` file:

```bash
PHRON_API_KEY=your_phron_api_key
```

Create the key under API Keys in the [Phron console](https://console.phron.net). `E2B_API_KEY` and `E2B_DOMAIN` are not read, so `@computesdk/e2b` and this adapter can run side by side.

## Usage

```typescript
import { phron } from '@computesdk/phron';

const compute = phron({
  apiKey: process.env.PHRON_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Phron!"');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');
const content = await sandbox.filesystem.readFile('/tmp/hello.py');

// URL for a server on port 3000 (private: see Port URLs)
const url = await sandbox.getUrl({ port: 3000 });

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface PhronConfig {
  /** Phron API key - if not provided, will use PHRON_API_KEY */
  apiKey?: string;
  /** Sandbox domain - if not provided, will use PHRON_DOMAIN, then phronsandbox.com */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000); also the new lifetime a resume sets */
  timeout?: number;
}
```

## Standard Sandbox or Devbox

The `templateId` chooses the [type](https://phron.net/docs/sandboxes/types/):

| `templateId` | Type |
| --- | --- |
| left out, `base`, `code` or your own template | Standard Sandbox: an isolated environment for running code |
| `computer` | Standard Devbox: a full Linux machine with Docker, systemd and a desktop |
| `computer@cpu=performance` | Performance Devbox: the Devbox on the Performance tier, with more sizes (Germany) |

```typescript
const devbox = await compute.instances.create({ templateId: 'computer' });
```

## Standard sizes

Phron takes vCPUs and memory on each create, so `sizeClass` works with any template: `xs` and `sm` are 1 vCPU / 2 GiB, `md` 2/4, `lg` 4/8, `xl` 8/16 and `2xl` 16/32 (not on the Standard Devbox). `3xl` is `unsupported`; native `cpuCount` or `memoryMB` with `sizeClass` is a `conflict`.

## Port URLs

Ports are private. Send the Sandbox's traffic token with each request:

```typescript
const response = await fetch(url, {
  headers: { 'e2b-traffic-access-token': sandbox.getInstance().trafficAccessToken! },
});
```

## Lifetime

A sandbox lives 5 minutes by default (`timeout`) and is then deleted with its files; the maximum is 365 days. `instance.extendLifetime(ms)` moves its current end time `ms` later. A pause ends the timeout, and a resume gives a new one: `config.timeout`, else 5 minutes.

## Limitations

- A foreground `runCommand` can be waited for up to 30 minutes; use `background` or `startProcess` for longer work.
- No snapshots, volumes or template builds through this adapter.
