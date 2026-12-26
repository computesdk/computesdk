---
description: >-
  Devsky provider for ComputeSDK - Debian 13 Firecracker microVMs in Paris with
  shell commands, file uploads and four fixed sizes.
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

# Devsky

[Devsky](https://devsky.cloud) provider for ComputeSDK - Debian 13 Firecracker microVMs in Paris with shell commands,
file uploads and four fixed sizes.

## Installation & Setup

```bash
npm install @computesdk/devsky
```

Create a Devsky Agent API key (`dv_sk_...`) with `vm:read` and `vm:write` scopes at
[dvsky.cloud/docs](https://devsky.cloud/docs) and add it to a `.env` file:

```bash
DEVSKY_API_KEY=dv_sk_your_key
```

## Usage

```typescript
import { devsky } from '@computesdk/devsky';

const compute = devsky({
  apiKey: process.env.DEVSKY_API_KEY,
});

// Create a 4 vCPU / 8 GiB / 30 GB VM
const sandbox = await compute.instances.create({ sizeClass: 'lg' });

// Run a command
const result = await sandbox.runCommand('echo "Hello from Devsky!"');
console.log(result.stdout);

// Write a file through the upload endpoint
await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from ComputeSDK!');

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface DevskyConfig {
  /** Devsky Agent API key (dv_sk_...) - falls back to DEVSKY_API_KEY. */
  apiKey?: string;
  /** Agent API base URL - falls back to DEVSKY_BASE_URL, then https://devsky.cloud/api/agent. */
  baseUrl?: string;
  /** Default native Devsky VM size when neither sizeClass nor size is passed. */
  size?: 's' | 'm' | 'l' | 'xl' | 'small' | 'medium' | 'big' | 'huge';
  /** Default outbound network mode for new VMs (open by default on the API). */
  egress?: 'open' | 'locked' | 'strict';
}
```

### Create Options

- `sizeClass`: see [Sizes](#sizes).
- `size`: Devsky's own size name or short alias, instead of `sizeClass`.
- `envs`: passed as `env` to the VM and applied to every command.
- `egress`: `open`, `locked` or `strict` outbound mode.
- `setupScript`: passed as `setup_script` to run at VM start.
- `idempotencyKey`: sent as `Idempotency-Key` (writes replay for 24 hours).

`snapshotId`, `templateId` and `image` are refused: Devsky always boots its Debian 13 image and exposes no snapshot or
template selection through the Agent API.

## Sizes

Devsky's four fixed VM sizes map onto ComputeSDK size classes:

| `sizeClass` | Devsky `size` | vCPU | RAM | Disk |
| --- | --- | ---: | ---: | ---: |
| `lg` | `small` | 4 | 8 GiB | 30 GB |
| `xl` | `medium` | 8 | 16 GiB | 60 GB |
| `2xl` | `big` | 16 | 32 GiB | 120 GB |
| `3xl` | `huge` | 32 | 64 GiB | 240 GB |

`xs`, `sm` and `md` are `unsupported`. The API accepts `s`, `m`, `l` and `xl` as aliases for the four sizes. Native
`size` with `sizeClass` is a conflict. See [Sandbox sizes](../reference/sizes.md).

## Lifetime and Commands

- A VM runs until it is stopped or deleted, so `provider.instances.lifetime` is `{ unbounded: true }`. The Agent API
  has no pause, resume, snapshot or template operations.
- `runCommand` executes through the VM user's shell. The Agent API stops commands after 300 seconds and caps output at
  256 KiB (`provider.instances.commandLimit` is `{ maxMs: 300000 }`). The API returns one combined output string, so
  `stderr` is empty except for a truncation notice; use redirection or markers if you need to separate streams.
- `cwd`, `env`, `background` and timeouts shorter than 300 seconds are wrapped into the command. A longer timeout is
  still capped by the API at 300 seconds. Commands are limited to 7,800 characters; upload a script for longer work.
- `filesystem.writeFile` uses the JSON upload endpoint (`POST /sandboxes/{name}/files`) and accepts up to 16 MiB decoded
  per request. Create parent directories first when needed. `readFile`, `mkdir`, `readdir`, `exists` and `remove` run
  through `runCommand`, so reads share the 256 KiB command output cap and fail with an error rather than returning a
  partial file above it.

## Notes

- The Agent API exposes no port preview URLs; `getUrl` throws. Connect over SSH or use the terminal link reported in
  `getInfo().metadata.terminal`.
- API keys are shown once and valid for 30 days by default (90 days maximum); create a replacement with
  `POST /api/agent/keys` before expiry.
- Devsky bills in prepaid 30-minute blocks from monthly subscriptions; unused monthly credit does not roll over. See
  [pricing](https://devsky.cloud/pricing) and the [Agent API docs](https://devsky.cloud/docs).
