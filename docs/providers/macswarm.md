---
description: >-
  MacSwarm provider for ComputeSDK - macOS sandboxes on Apple silicon with
  commands, files, and Xcode.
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

# MacSwarm

[MacSwarm](https://macswarm.com) provider for ComputeSDK - macOS sandboxes on Apple silicon with commands, files, and Xcode. Each sandbox is driven over MacSwarm's REST API.

## Installation & Setup

```bash
npm install @computesdk/macswarm
```

Create an API key at [macswarm.com](https://macswarm.com) (keys start with `msk_live_`), then add it to a `.env` file:

```bash
MACSWARM_API_KEY=msk_live_your_api_key
```

Optionally set `MACSWARM_API_URL` to point at another MacSwarm API origin. The default is `https://api.macswarm.com`.

## Usage

```typescript
import { macswarm } from '@computesdk/macswarm';

const compute = macswarm({
  apiKey: process.env.MACSWARM_API_KEY,
});

// Create a sandbox: a macOS machine on Apple silicon
const sandbox = await compute.instances.create({ timeout: 15 * 60_000 });

// Write a file and run it
await sandbox.filesystem.writeFile('/tmp/hello.sh', 'echo "Hello from a Mac!"');
const result = await sandbox.runCommand('sh /tmp/hello.sh');
console.log(result.stdout); // "Hello from a Mac!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface MacswarmConfig {
  /** MacSwarm API key (msk_live_...) - if not provided, will use MACSWARM_API_KEY env var */
  apiKey?: string;
  /** Base URL of the MacSwarm API - falls back to MACSWARM_API_URL, then https://api.macswarm.com */
  baseUrl?: string;
  /** Default sandbox lifetime in seconds (60-28800) when create() gets no timeout. Default 900 */
  timeout?: number;
  /** How long create() waits for a starting sandbox to become running, in ms. Default 180000 */
  readyTimeoutMs?: number;
  /** Interval between readiness polls, in ms. Default 1000 */
  pollIntervalMs?: number;
  /** When true, ask MacSwarm for an isolated sandbox */
  isolated?: boolean;
}
```

`timeout` on `create()` is milliseconds, matching ComputeSDK. The adapter converts it to whole seconds for `POST /v1/sandboxes` (60 seconds at least, 8 hours at most, 15 minutes by default). The lifetime is absolute from creation and cannot be extended.

A create that answers `starting` is polled until the sandbox is `running`.

### Operating system

MacSwarm boots macOS only: `provider.os.list()` is `['macos']`. `create({ os: 'macos' })` creates as usual, and `create({ os: 'linux' })` fails before any request with `InstanceOsError` code `unsupported`, so `compute` with several providers moves on to the next one. See [operating systems](../reference/os.md). `@computesdk/macswarm/metadata` carries the same declarations (OS, lifetime, command limit) without the API client.

## Commands

`runCommand` takes `cwd`, `env`, `timeout` and `background`. Command `timeout` is milliseconds in ComputeSDK and seconds on MacSwarm (2 minutes by default, 1 hour at most). A command killed at its timeout returns exit code `124`.

## Files

`readFile` and `writeFile` use MacSwarm's file routes. `mkdir`, `readdir` and `exists` run as shell commands. `remove` deletes a file through the files route and uses `rm -rf` for a directory.

## Limitations

- **No port URLs.** `getUrl` throws: a sandbox exposes no ports to the internet.
- **No `sizeClass`.** Every sandbox has one fixed shape.
- **Rate limit.** 300 requests per minute per client.
