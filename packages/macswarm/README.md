# @computesdk/macswarm

[MacSwarm](https://macswarm.com) provider for ComputeSDK - macOS sandboxes on Apple silicon with commands, files, and Xcode. Each sandbox is driven over MacSwarm's REST API: create a Mac, run shell commands, and read or write files until the sandbox is destroyed or its lifetime ends.

## Installation

```bash
npm install @computesdk/macswarm
```

## Setup

Create an API key at [macswarm.com](https://macswarm.com) (keys start with `msk_live_`), then set it:

```bash
MACSWARM_API_KEY=msk_live_your_api_key
```

Other environment variables, all optional:

| Variable | Effect |
| --- | --- |
| `MACSWARM_API_URL` | Points the provider at another MacSwarm API origin. Default `https://api.macswarm.com`. |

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
  /** MacSwarm API key (msk_live_...) - if not provided, falls back to the MACSWARM_API_KEY env var */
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

### Create options

| Option | Maps to | Notes |
| --- | --- | --- |
| `timeout` | `timeout` | How long the sandbox may live, in **milliseconds** at the ComputeSDK layer. The adapter converts to whole seconds for MacSwarm. 15 minutes by default, 8 hours at most. Absolute from creation; cannot be extended. |
| `metadata` | `metadata` | String map stored on the sandbox. |
| `os` | — | `'macos'` creates as usual. `'linux'` fails before any request. |

A create that answers `starting` is polled with `GET /v1/sandboxes/{id}` until `status` is `running`.

MacSwarm ends every sandbox within 8 hours of its create, so the provider declares `maxMs` 8 hours, and `extendLifetime` is not available. A longer `timeout` is sent as is, for MacSwarm to judge.

## Commands

`runCommand` takes `cwd`, `env`, `timeout` and `background`:

```typescript
const result = await sandbox.runCommand('xcodebuild -version', {
  cwd: '/tmp',
  env: { CI: '1' },
  timeout: 20 * 60_000,     // 2 minutes by default, 1 hour at most
});
```

- ComputeSDK `timeout` is milliseconds; MacSwarm exec `timeout` is seconds (1-3600).
- A command killed at its timeout returns exit code `124` and `timedOut: true`.
- `{ background: true }` starts the command and returns at once. A `null` exit code from the API is reported as `0`.
- Command text is at most 32 KB. Each of stdout and stderr is at most 256 KB.

## Files

```typescript
await sandbox.filesystem.writeFile('/tmp/src/main.swift', source);
const log = await sandbox.filesystem.readFile('/tmp/build.log');
await sandbox.filesystem.mkdir('/tmp/out');
const entries = await sandbox.filesystem.readdir('/tmp/src');
const there = await sandbox.filesystem.exists('/tmp/out/app.zip');
await sandbox.filesystem.remove('/tmp/out');
```

- `readFile` and `writeFile` use MacSwarm's file routes (read up to 192,000 bytes, write up to 262,144 bytes). Parent directories are created on write.
- `mkdir`, `readdir` and `exists` run as shell commands on macOS.
- `remove` deletes a file through the files route, and uses `rm -rf` when the path is a directory.

## Operating system

MacSwarm boots macOS only: `provider.os.list()` is `['macos']`. `create({ os: 'macos' })` creates as usual, and `create({ os: 'linux' })` fails before any request with `InstanceOsError` code `unsupported`. `@computesdk/macswarm/metadata` carries the same declarations (OS, lifetime, command limit) without running commands.

## Standard sizes

MacSwarm does not support `sizeClass`. Every sandbox has the same fixed shape, and `POST /v1/sandboxes` takes no CPU, memory or disk fields.

## Supported Operations

| Method | Supported | Notes |
| --- | --- | --- |
| `create` | ✅ | Supports `timeout`, `metadata`, and `os: 'macos'`. |
| `getById` | ✅ | `null` when the sandbox does not exist. |
| `list` | ✅ | Active sandboxes, newest first. |
| `destroy` | ✅ | Idempotent. |
| `runCommand` | ✅ | `cwd`, `env`, `timeout`, `background`. |
| `getInfo` | ✅ | |
| `filesystem` | ✅ | `readFile` / `writeFile` / file `remove` over the file routes; directories and listing through the shell. |
| `getUrl` | ❌ | Sandboxes expose no ports to the internet. |
| `sizeClass` | ❌ | One fixed shape. |

## Limitations

- **No port URLs.** `getUrl` throws: a sandbox exposes no ports to the internet.
- **Lifetime is absolute.** A sandbox cannot be extended past its create timeout.
- **Rate limit.** 300 requests per minute per client. The adapter respects `Retry-After`.
- **No templates or snapshots** through ComputeSDK.

## Support

- [MacSwarm](https://macswarm.com) · [info@macswarm.com](mailto:info@macswarm.com)
- [ComputeSDK issues](https://github.com/computesdk/computesdk/issues)

## License

MIT
