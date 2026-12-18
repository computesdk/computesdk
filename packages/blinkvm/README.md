# @computesdk/blinkvm

[BlinkVM](https://blinkvm.dev) provider for ComputeSDK: Linux microVM sandboxes with command streaming, files, private preview URLs, pause/resume with memory kept, and snapshots. It uses BlinkVM's SDK, [`@blinkdotnew/blinkvm`](https://www.npmjs.com/package/@blinkdotnew/blinkvm).

## Installation

```bash
npm install computesdk @computesdk/blinkvm
```

Requires Node.js 22 or later.

## Setup

Create an API key in the [BlinkVM console](https://app.blinkvm.dev):

```bash
export BLINK_SANDBOX_API_KEY=odr_...
```

`BLINKVM_API_KEY` works too, or pass `apiKey`.

## Usage

```typescript
import { compute } from 'computesdk';
import { blinkvm } from '@computesdk/blinkvm';

const client = compute({ provider: blinkvm({}) });
const sandbox = await client.instances.create({ timeout: 600_000 });

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from BlinkVM');
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

await sandbox.destroy();
```

## Configuration

| Option | Default | Purpose |
| --- | --- | --- |
| `apiKey` | `BLINK_SANDBOX_API_KEY`, then `BLINKVM_API_KEY` | API key |
| `apiUrl` | `https://api.blinkvm.dev` | API endpoint |
| `template` | BlinkVM's `default` image (Debian 12, Node.js 22, Python 3) | Template for creates without `templateId` |
| `timeout` | 5 minutes | Sandbox lifetime for creates without `timeout` |
| `user` | the template's user (`user`) | User that commands and file operations run as; `root` works |

## Create options

- `timeout`: sandbox lifetime in ms, counted from creation, at most 24 hours.
- `templateId` or `snapshotId`: what the sandbox boots from.
- `envs`, `metadata`.
- `sizeClass`: `md` (`medium-x64`, 2 vCPU / 8 GiB) or `lg` (`large-x64`, 4 vCPU / 16 GiB). Native `size`, `cpuCount` and `memoryMB` also work, but not together with `sizeClass`.
- `allowInternetAccess: false` blocks outbound traffic; `network` takes `allowOut`/`denyOut` lists.
- `lifecycle: { onTimeout: 'pause' }` pauses instead of deleting at the end of the lifetime.
- `idempotencyKey` makes a retried create return the first sandbox.

- `image` (`"ubuntu:24.04"`): the first create builds a BlinkVM template from the image, pinned to its current digest and to the size's architecture (`img-` and a hash), and later creates start from it; a tag pushed since is a new template. A tag's digest is read from Docker Hub, GHCR, public ECR or Quay anonymously; pass any other image pinned (`name@sha256:...`). A failed digest read throws a `retryable` error (`code: 'image_digest_unavailable'`). A template whose build failed is reported, not built again (delete it to retry). The image's default user must be root. `image` takes no `templateId` or `snapshotId`. Two processes creating a never-built image at the same moment may both start a build; BlinkVM keeps the later one and both wait for it.

`volumes` are refused.

## Behavior

- Commands run in bash with live `onStdout`/`onStderr`. Without `cwd` they start in `$HOME`. They have no deadline unless `timeout` is set; a timed-out command returns exit code 124.
- `getUrl({ port })` returns a private preview URL that carries a token. `public: true` is refused.
- `pause()`/`resume()` keep memory and running processes.
- `extendLifetime(ms)` sets the remaining lifetime to `ms` from now.
- `provider.snapshot.create(id)` saves the root filesystem and memory without stopping the source; `snapshotId` starts new sandboxes from it.

## Tests

```bash
pnpm --filter @computesdk/blinkvm test
```

The conformance suite runs live when `BLINK_SANDBOX_API_KEY` (or `BLINKVM_API_KEY`) is set, and mocked otherwise.
