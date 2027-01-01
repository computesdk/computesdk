# @computesdk/nodus

Nodus provider for ComputeSDK: E2B-compatible full Linux microVM sandboxes (Docker and systemd inside), with filesystem access, streaming commands, background processes, pause/resume, snapshots and per-port preview URLs.

[Nodus](https://nodus-compute.ai) serves E2B's API. This provider is `@computesdk/e2b` pointed at Nodus: it wraps the `e2b` npm SDK and passes Nodus's domain (`nodus-compute.ai` by default) to every SDK call (create, connect, list, kill, pause, snapshot, template), so no call falls back to `api.e2b.app`.

## Installation

```bash
npm install @computesdk/nodus
```

## Setup

1. Create an API key in the [Nodus console](https://console.nodus-compute.ai).
2. Set the environment variable:

```bash
export NODUS_API_KEY=nd_your_64_hex_key_from_the_console
```

Create a key at https://console.nodus-compute.ai. `E2B_API_KEY` is not read: it may hold a key for E2B itself.

## Quick Start

```typescript
import { compute } from 'computesdk';
import { nodus } from '@computesdk/nodus';

compute.setConfig({
  provider: nodus({ apiKey: process.env.NODUS_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('python3 -c "print(6 * 7)"');
console.log(result.stdout); // 42

await sandbox.destroy();
```

Or call the provider factory directly:

```typescript
import { nodus } from '@computesdk/nodus';

const sdk = nodus({ apiKey: process.env.NODUS_API_KEY });
const sandbox = await sdk.sandbox.create();
```

## Configuration

### Environment Variables

```bash
export NODUS_API_KEY=nd_your_64_hex_key_from_the_console
# Optional: the domain (default nodus-compute.ai)
export NODUS_DOMAIN=nodus-compute.ai
```

- API key: `config.apiKey` → `NODUS_API_KEY`
- Domain: `config.domain` → `NODUS_DOMAIN` → `nodus-compute.ai`

`E2B_API_KEY` and `E2B_DOMAIN` are not read, so the same process can use `@computesdk/e2b` for E2B and this provider for Nodus, and an E2B key is never sent to Nodus.

### Configuration Options

```typescript
interface NodusConfig {
  /** Nodus API key (nd_ + 64 hex, from the console). Falls back to NODUS_API_KEY. */
  apiKey?: string;
  /** Domain, default 'nodus-compute.ai'. Falls back to NODUS_DOMAIN. */
  domain?: string;
  /** Template to boot per standard sizeClass (default: `md` boots the public `base` template). */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Sandbox lifetime in milliseconds (default 300000; at most 24 h) */
  timeout?: number;
}
```

## Features

- **Command execution**: real exit codes, env and cwd per command; a non-zero exit is returned, not thrown
- **Streaming and processes**: stdout/stderr streaming, stdin, background processes and signals (envd, as on E2B)
- **Pause/resume**: pause keeps memory and the filesystem (`pauseMode: 'full'`)
- **Lifetime**: 300,000 ms by default (`timeout`), at most 24 hours from each start; a longer request is clamped. `instance.extendLifetime(ms)` moves the sandbox's current end time `ms` later.
- **Filesystem**: read, write, list, mkdir, exists, remove
- **Preview URLs**: `getUrl({ port })` returns `https://{port}-{instanceId}-preview.nodus-compute.ai`
- **Snapshots**: snapshot a running sandbox, boot new sandboxes from it, list and delete your snapshots. Snapshots are private to your account.
- **Templates**: `template.list()` returns the public `base` template. Custom template builds are not open yet.

## API Reference

### Command Execution

```typescript
const result = await sandbox.runCommand('ls -la');

const failed = await sandbox.runCommand('exit 3');
console.log(failed.exitCode); // 3
```

### Filesystem Operations

```typescript
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');
const content = await sandbox.filesystem.readFile('/tmp/hello.py');
await sandbox.filesystem.mkdir('/tmp/data');
const files = await sandbox.filesystem.readdir('/tmp');
const exists = await sandbox.filesystem.exists('/tmp/hello.py');
await sandbox.filesystem.remove('/tmp/hello.py');
```

### Preview URLs

```typescript
const url = await sandbox.getUrl({ port: 3000 });
// => https://3000-<instanceId>.nodus-compute.ai
```

## Standard sizes

A Nodus template fixes CPU and memory. One standard size is offered today:

| `sizeClass` | Template | vCPU / Memory |
| --- | --- | --- |
| `md` | `base` | 4 vCPU / 8 GiB (Ubuntu with Docker, Node, Python, Go and Rust) |

Other size classes resolve to `unknown`. With `templateId` or `snapshotId`, `sizeClass` is `unsupported`; with native `cpuCount` or `memoryMB` it is a `conflict`.

```typescript
const sdk = nodus({ apiKey: process.env.NODUS_API_KEY });
const sandbox = await sdk.sandbox.create({ sizeClass: 'md' }); // boots `base` (4 vCPU / 8 GiB)
```

## Limitations

- No volumes yet.
- 20 sandboxes in use per account, paused included (`429` beyond that; higher limits on request); each runs up to 24 hours per start.
- Custom template builds aren't open; snapshot a configured sandbox instead.
- One region: us-central1 (Iowa). Capacity starts on demand: the first sandbox after an idle period waits about 20 seconds while a worker resumes, and one that needs a new worker about a minute; later ones start in about a second.
- Billed at $0.2188 per running sandbox-hour, by the second; paused sandboxes aren't charged for compute.

## Support

- [Nodus docs](https://nodus-compute.ai/docs)
- [ComputeSDK Issues](https://github.com/computesdk/computesdk/issues)

## License

MIT
