# @computesdk/digitalocean

DigitalOcean Sandboxes provider for ComputeSDK. Creates hardware-isolated microVMs via [`@digitalocean/dots/sandbox`](https://github.com/digitalocean/dots/tree/feat/sandbox-sdk) and runs commands with the native files API under `/workspace`.

## Installation

```bash
npm install @computesdk/digitalocean
```

The Sandbox SDK is currently consumed from the `feat/sandbox-sdk` branch of `@digitalocean/dots` until it is published on npm.

## Setup

```bash
export DIGITALOCEAN_ACCESS_TOKEN=dop_v1_...
# Optional: non-default API host (e.g. internal test API)
export DIGITALOCEAN_API_URL=https://api.digitalocean.com
```

## Quick Start

```typescript
import { digitalocean } from '@computesdk/digitalocean';

const compute = digitalocean({
  token: process.env.DIGITALOCEAN_ACCESS_TOKEN,
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('echo "Hello from DigitalOcean!"');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/workspace/hello.txt', 'hi');
console.log(await sandbox.filesystem.readFile('/workspace/hello.txt'));

await sandbox.destroy();
```

## Configuration

```typescript
interface DigitalOceanConfig {
  /** API token — falls back to DIGITALOCEAN_ACCESS_TOKEN */
  token?: string;
  /** API origin — falls back to DIGITALOCEAN_API_URL, then https://api.digitalocean.com */
  apiUrl?: string;
  /** Template name (default: coding-base) */
  template?: string;
  /** Size slug (default: mars-2vcpu-4gb) */
  size?: string;
  /** When false, egress is limited to the platform file-transfer host */
  allowInternetAccess?: boolean;
}
```

## Features

- Command execution via `sandbox.exec` (shell string or argv)
- Native filesystem under `/workspace` (`files.upload` / `download` / `list` / …)
- Streaming command output (`onStdout` / `onStderr`)
- Standard `sizeClass` mapping to DigitalOcean mars size slugs
- List / get / destroy sandboxes

## Limitations

- **No public port URLs** — `getUrl` throws; DigitalOcean Sandboxes do not expose ingress URLs in this adapter.
- **Filesystem is `/workspace`-rooted** — paths outside `/workspace` are rejected by this provider (no shell FS fallback on the scored path).
- Sandboxes bill until destroyed, including while paused.

## Standard sizes

| `sizeClass` | DigitalOcean `size` | Resolved shape |
| --- | --- | --- |
| `xs` | `mars-1vcpu-1gb` | 1 vCPU / 1024 MiB |
| `md` | `mars-2vcpu-4gb` | 2 vCPU / 4096 MiB |
| `lg` | `mars-4vcpu-8gb` | 4 vCPU / 8192 MiB |
| `2xl` | `mars-16vcpu-32gb` | 16 vCPU / 32768 MiB |
| `sm`, `xl`, `3xl` | — | unsupported (no matching enabled slug) |

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'md' });
```

## License

MIT
