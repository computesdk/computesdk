# @computesdk/lumicage

LumiCage provider for ComputeSDK: E2B-compatible sandboxes in Singapore, with filesystem access, streaming commands, background processes, pause/resume, snapshots and per-port preview URLs.

[LumiCage](https://lumicage.com) serves E2B's API. This provider is `@computesdk/e2b` pointed at LumiCage: it wraps the `e2b` npm SDK and passes LumiCage's domain (`lumicage.dev` by default) to every SDK call (create, connect, list, kill, pause, snapshot, template), so no call falls back to `api.e2b.app`.

## Installation

```bash
npm install @computesdk/lumicage
```

## Setup

1. Create an API key in the [LumiCage console](https://console.lumicage.com).
2. Set the environment variable:

```bash
export LUMICAGE_API_KEY=e2b_your_api_key_here
```

LumiCage keys have the `e2b_` prefix like E2B's, but `E2B_API_KEY` is not read: it may hold a key for E2B itself.

## Quick Start

```typescript
import { compute } from 'computesdk';
import { lumicage } from '@computesdk/lumicage';

compute.setConfig({
  provider: lumicage({ apiKey: process.env.LUMICAGE_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('python3 -c "print(6 * 7)"');
console.log(result.stdout); // 42

await sandbox.destroy();
```

Or call the provider factory directly:

```typescript
import { lumicage } from '@computesdk/lumicage';

const sdk = lumicage({ apiKey: process.env.LUMICAGE_API_KEY });
const sandbox = await sdk.sandbox.create();
```

## Configuration

### Environment Variables

```bash
export LUMICAGE_API_KEY=e2b_your_api_key_here
# Optional: the domain (default lumicage.dev)
export LUMICAGE_DOMAIN=lumicage.dev
```

- API key: `config.apiKey` → `LUMICAGE_API_KEY`
- Domain: `config.domain` → `LUMICAGE_DOMAIN` → `lumicage.dev`

`E2B_API_KEY` and `E2B_DOMAIN` are not read, so the same process can use `@computesdk/e2b` for E2B and this provider for LumiCage, and an E2B key is never sent to LumiCage.

### Configuration Options

```typescript
interface LumiCageConfig {
  /** LumiCage API key (e2b_…). Falls back to LUMICAGE_API_KEY. */
  apiKey?: string;
  /** Domain, default 'lumicage.dev'. Falls back to LUMICAGE_DOMAIN. */
  domain?: string;
  /** Template to boot per standard sizeClass (defaults to platform public `base-xs`..`base-xl`). */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Sandbox lifetime in milliseconds (default 300000; at most 1 h on Base, 24 h on Pro) */
  timeout?: number;
}
```

## Features

- **Command execution**: real exit codes, env and cwd per command; a non-zero exit is returned, not thrown
- **Streaming and processes**: stdout/stderr streaming, stdin, background processes and signals (envd, as on E2B)
- **Pause/resume**: pause keeps memory and the filesystem
- **Lifetime**: 300,000 ms by default (`timeout`), at most 24 hours on Pro and 1 hour on Base (LumiCage's "Longest run", https://lumicage.com/pricing). `instance.extendLifetime(ms)` moves the sandbox's current end time `ms` later. Set `lifetimePlan: 'pro'` to declare Pro's 24 hours.
- **Filesystem**: read, write, list, mkdir, exists, remove
- **Preview URLs**: `getUrl({ port })` returns `https://{port}-{instanceId}.lumicage.dev`
- **Snapshots and templates**: snapshot a running sandbox; list and delete templates
- **Templates**: `template.create()` builds from an image; or build from a Dockerfile with the E2B SDK's `Template.build()` or the E2B CLI, with `E2B_DOMAIN=lumicage.dev`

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
// => https://3000-<instanceId>.lumicage.dev
```

## Standard sizes

A LumiCage template fixes CPU and memory, so each standard `sizeClass` boots a platform-provided public `base-*` template by default:

| `sizeClass` | Template | vCPU / Memory | Plan |
| --- | --- | --- | --- |
| `xs` | `base-xs` | 1 vCPU / 1 GiB | Base & Pro |
| `sm` | `base-sm` | 1 vCPU / 2 GiB | Base & Pro |
| `md` | `base-md` | 2 vCPU / 4 GiB | Base & Pro |
| `lg` | `base-lg` | 4 vCPU / 8 GiB | Base & Pro |
| `xl` | `base-xl` | 8 vCPU / 16 GiB | Pro only (rejected on Base) |

Override any tier (or add custom templates for other tiers) via `sizeTemplates`. With `templateId` or `snapshotId`, `sizeClass` is `unsupported`; with native `cpuCount` or `memoryMB` it is a `conflict`.

```typescript
const sdk = lumicage({ apiKey: process.env.LUMICAGE_API_KEY });
const sandbox = await sdk.sandbox.create({ sizeClass: 'md' }); // boots public `base-md` (2 vCPU / 4 GiB)
```

`xl` requires a Pro account (Base accounts cap at 4 vCPU / 8 GiB and reject `base-xl` at creation time — see [limits and billing](https://lumicage.com/docs/limits-and-billing)).

## Limitations

- No volumes yet.
- One region: Singapore.

## Support

- [LumiCage docs](https://lumicage.com/docs)
- [ComputeSDK Issues](https://github.com/computesdk/computesdk/issues)

## License

MIT
