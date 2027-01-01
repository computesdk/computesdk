# @computesdk/cubicle

[Cubicle](https://cubicle.sh) provider for ComputeSDK — fast QEMU/KVM microVM sandboxes with native command streaming, filesystem operations, memory-preserving pause/resume, and decoupled snapshots.

## Installation

```bash
npm install @computesdk/cubicle
```

## Setup

Create an API key at [app.cubicle.sh](https://app.cubicle.sh) and export it:

```bash
export CUBICLE_API_KEY=cbk_...
```

## Usage

```typescript
import { cubicle } from '@computesdk/cubicle'

const compute = cubicle({
  apiKey: process.env.CUBICLE_API_KEY,
})

// Create a Box (defaults to `small`: 2 vCPU / 4 GiB RAM / 40 GiB disk)
const sandbox = await compute.instances.create()

// Run a command
const result = await sandbox.runCommand('node -v')
console.log(result.stdout)

// Native filesystem operations
await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Cubicle!')
const text = await sandbox.filesystem.readFile('/tmp/hello.txt')
console.log(text)

// Clean up
await sandbox.destroy()
```

## Standard Sizes (`sizeClass`)

| ComputeSDK `sizeClass` | Cubicle `size` | vCPU | RAM | Disk |
| --- | --- | ---: | ---: | ---: |
| `md` | `small` | 2 | 4 GiB | 40 GiB |
| `lg` | `default` | 4 | 8 GiB | 40 GiB |
| `xl` | `large` | 8 | 16 GiB | 80 GiB |
| `2xl` | `xlarge` | 16 | 32 GiB | 160 GiB |

`xs` (1 vCPU / 1 GiB), `sm` (1 vCPU / 2 GiB), and `3xl` (32 vCPU / 64 GiB) are not offered by Cubicle and report `status: 'unsupported'` through `cubicleMetadata().sizes`. The default `payg` plan allows `small` (`md`) and `default` (`lg`); `large` (`xl`) requires the `team` plan and `xlarge` (`2xl`) requires `scale`.

## Configuration Options

```typescript
interface CubicleConfig {
  /** Cubicle API key (`cbk_...`). Falls back to `CUBICLE_API_KEY`. */
  apiKey?: string
  /** Cubicle API base URL. Falls back to `CUBICLE_API_URL`, then `https://api.cubicle.sh`. */
  apiUrl?: string
  /** Default organization slug or UUID when an account spans multiple orgs. */
  org?: string
  /** Default Box size when `sizeClass` and `size` are omitted (default: `'small'`). */
  size?: 'small' | 'default' | 'large' | 'xlarge'
  /** Default base image when `baseImage` is omitted (default: `'debian-desktop'`). */
  baseImage?: 'debian-desktop' | 'debian-cloud' | 'omarchy-desktop' | 'ubuntu-ci'
  /** Default idle auto-pause timeout in seconds (`null` disables idle pause). */
  pauseOnIdleSeconds?: number | null
}
```

## Capabilities & Lifecycle

- **Pause / Resume:** QEMU memory-pause preserves running processes and RAM (`pauseCapabilities: { memory: true }`).
- **Snapshots:** Captures rootfs and memory while keeping the source Box running; saved snapshots survive deletion of the source Box (`capabilities: { scope: 'rootfs', memory: true, destroysSource: false }`). Restore into a new Box with `compute.instances.create({ snapshotId })`.
- **Streaming:** Native live `onStdout`/`onStderr` streaming through Cubicle's command output streams.
- **Filesystem:** Native file operations (`readFile`, `writeFile`, `readdir`, `exists`, `remove`). `writeFile` always writes with mode `0600` and replaces final symlinks; `readFile` follows symlinks via a shell fallback when needed.
- **Previews (`getUrl`):** Cubicle previews are auth-protected by default. `getUrl({ port })` returns Cubicle's browser-only `/_cubicle/access#token` link (exchanging the `#fragment` token for a browser session cookie), so calling `fetch(url)` directly or appending a path to it will not reach the app. For programmatic access with `X-Cubicle-Preview-Token`, read `url` and `token` from `sandbox.getInstance().previews.get(port)` after calling `getUrl({ port })`. Tokens are only returned on creation or rotation: pass `newToken: true` to rotate the token (invalidating earlier URLs and browser sessions), or when calling `getUrl` on a re-fetched sandbox handle whose port already has a preview. Unauthenticated `public: true` previews and direct `ws`/`wss` URLs are not supported.
- **Lifetime & Command Limits:** Paid Boxes have no fixed maximum runtime (`lifetime: { unbounded: true }`). Foreground commands default to 60 s and support timeouts up to 7 days (`commandLimit: { maxMs: 604_800_000, defaultMs: 60_000 }`).
