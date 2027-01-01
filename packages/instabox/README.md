# @computesdk/instabox

InstaBox provider for ComputeSDK: Firecracker Linux machines (Debian 13, amd64) with a persistent `/data` disk.
Machines pause with their memory, save to snapshots, and publish any port as a public or private URL.

## Installation

```bash
npm install @computesdk/instabox
```

## Setup

1. Create an API key at [dashboard.instabox.sh/api-keys](https://dashboard.instabox.sh/api-keys)
2. Set the environment variable:

```bash
export INSTABOX_API_KEY=ibk_your_api_key
```

## Quick Start

```typescript
import { instabox } from '@computesdk/instabox';

const compute = instabox({});
const machine = await compute.instances.create({ sizeClass: 'lg' }); // 4 vCPU / 8 GiB

const result = await machine.runCommand('uname -a');
console.log(result.stdout);

await machine.filesystem.writeFile('/data/home/hello.txt', 'hi');
const url = await machine.getUrl({ port: 3000 }); // public https URL

await machine.destroy();
```

## Configuration

| Option | Environment variable | Default |
|---|---|---|
| `apiKey` | `INSTABOX_API_KEY` | |
| `apiUrl` | `INSTABOX_API_URL` | `https://api.instabox.sh` |

## Features

- Commands with `cwd`, `env` and a timeout of up to 10 minutes; `background: true` starts a detached job with no time limit.
- Streamed output (`onStdout` / `onStderr`).
- Native file API: read, write, list, exists and remove. Relative paths start at `/data/home`.
- `getUrl({ port })` publishes a public URL for a new port; a port that is already published keeps its access.
  `public: true` makes it public, and `public: false` makes it private and returns a URL with its token.
  InstaBox shows a private port's token only once, so ask again with `newToken: true`.
- `pause()` keeps memory and running programs; `resume()` brings them back.
- Snapshots save the system disk and `/data` (not memory). Start new machines from one with `snapshotId`.

## Sizes

`@computesdk/instabox/metadata` exports the standard sizes and lifecycle declarations
without loading the InstaBox client. The hosted account's `allowedSpecs` determines
which sizes it can create. The native `diskGiB` option must match the size's data disk
on the hosted service.

| `sizeClass` | vCPU / RAM |
|---|---|
| `md` | 2 / 4 GiB |
| `lg` | 4 / 8 GiB |
| `xl` | 8 / 16 GiB |
| `2xl` | 16 / 32 GiB |
| `3xl` | 32 / 64 GiB |

`xs` and `sm` are unsupported: InstaBox has no 1 vCPU size. Which sizes you can use depends on your plan
(the free plan only has 4 / 8 GiB).
