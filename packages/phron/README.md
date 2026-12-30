# @computesdk/phron

Phron provider for ComputeSDK: [Phron](https://phron.net/products/sandboxes/) Sandboxes and Devboxes, with filesystem access, streaming commands, background processes, pause/resume and per-port URLs.

Phron serves an [E2B-compatible API](https://phron.net/docs/sandboxes/e2b/). This provider wraps the `e2b` npm SDK and passes Phron's domain (`phronsandbox.com` by default) to every SDK call, so no call falls back to `api.e2b.app`.

## Installation

```bash
npm install computesdk @computesdk/phron
```

## Setup

1. Create a Phron API key under API Keys in the [Phron console](https://console.phron.net). Sandboxes are made in the key's Workspace.
2. Set the environment variable:

```bash
export PHRON_API_KEY=your_phron_api_key
```

## Quick Start

```typescript
import { compute } from 'computesdk';
import { phron } from '@computesdk/phron';

compute.setConfig({
  provider: phron({ apiKey: process.env.PHRON_API_KEY }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('echo "Hello from Phron"');
console.log(result.stdout);

await sandbox.destroy();
```

## Configuration

### Environment Variables

```bash
export PHRON_API_KEY=your_phron_api_key
# Optional: the Sandbox domain (default phronsandbox.com)
export PHRON_DOMAIN=phronsandbox.com
```

- API key: `config.apiKey` → `PHRON_API_KEY`
- Domain: `config.domain` → `PHRON_DOMAIN` → `phronsandbox.com`

`E2B_API_KEY` and `E2B_DOMAIN` are not read, so the same process can use `@computesdk/e2b` for E2B and this provider for Phron.

### Configuration Options

```typescript
interface PhronConfig {
  /** Phron API key. Falls back to PHRON_API_KEY. */
  apiKey?: string;
  /** Sandbox domain, default 'phronsandbox.com'. Falls back to PHRON_DOMAIN. */
  domain?: string;
  /** Sandbox lifetime in milliseconds (default 300000, at least 60000). Also the new lifetime a resume sets. */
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
const sdk = phron({ apiKey: process.env.PHRON_API_KEY });
const devbox = await sdk.sandbox.create({ templateId: 'computer' });
```

A template name also takes a disk size and a Location after `@`, such as `base@disk=20` or `computer@cpu=performance,disk=60`.

## Sizes

Phron takes vCPUs and memory on each create, so `sizeClass` works with any template:

| `sizeClass` | vCPU / Memory |
| --- | --- |
| `xs`, `sm` | 1 vCPU / 2 GiB |
| `md` | 2 vCPU / 4 GiB |
| `lg` | 4 vCPU / 8 GiB |
| `xl` | 8 vCPU / 16 GiB |
| `2xl` | 16 vCPU / 32 GiB (Standard Sandbox and Performance Devbox) |

`3xl` is `unsupported`. Other shapes are set with the native `cpuCount` and `memoryMB` options; see the [sizes and prices](https://phron.net/pricing/sandboxes/) Phron offers. Without either, a Sandbox has its template's size.

```typescript
const sandbox = await sdk.sandbox.create({ templateId: 'computer', sizeClass: 'lg' });
```

## Features

- **Command execution**: real exit codes, env and cwd per command; a non-zero exit is returned, not thrown
- **Streaming and processes**: stdout/stderr streaming, stdin, background processes and signals
- **Filesystem**: read, write, list, mkdir, exists, remove
- **Pause/resume**: a pause keeps memory, processes and files
- **Lifetime**: 5 minutes by default (`timeout`), at most 365 days. `instance.extendLifetime(ms)` moves the current end time `ms` later
- **Variables and metadata**: `envs` and `metadata` at create

## Port URLs

`getUrl({ port })` returns `https://{port}-{sandboxId}.phronsandbox.com`. Ports are private: send the Sandbox's traffic token with each request.

```typescript
const url = await sandbox.getUrl({ port: 3000 });
const response = await fetch(url, {
  headers: { 'e2b-traffic-access-token': sandbox.getInstance().trafficAccessToken! },
});
```

## Limitations

- When a Sandbox's `timeout` passes, the Sandbox is deleted with its files.
- A pause ends the timeout. `resume()`, and `getById()` on a paused Sandbox, give it a new one: `config.timeout`, else 5 minutes.
- A foreground `runCommand` can be waited for up to [30 minutes](https://phron.net/docs/sandboxes/pause-and-timeouts/); use `background` or `startProcess` for longer work.
- `list()` returns records; use `getById()` to run commands on one.
- No snapshots, volumes or template builds through this provider. Publish templates in Phron, and set the [egress policy](https://phron.net/docs/sandboxes/egress/) with the Phron console or API.

## Support

- [Phron Sandbox docs](https://phron.net/docs/sandboxes/)
- [ComputeSDK Issues](https://github.com/computesdk/computesdk/issues)

## License

MIT
