---
description: >-
  Set up the Sprites provider for ComputeSDK, configure your token, and create
  cloud sandboxes to run commands and expose apps.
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

# Sprites

Sprites provider for ComputeSDK - cloud sandboxes powered by Sprites

## Start with the router

The fastest way to try Sprites is the ComputeSDK starter. With Node.js 22 or later:

```bash
npm create sprites
```

The starter offers to install `@computesdk/cli`, guides setup and creates a sandbox pinned to Sprites. You do not need a local Sprites SDK. If you already have the CLI, run `compute new sprites` instead.

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Sprites key.

To call Sprites directly from your own code with your own credentials, use the adapter package below.

## Sprites v1 and S2

Sprites organizations run on one of two backends, and each sprite reports which one (`backend: "sprites_1"` or `"sprites_2"`). The adapter checks it on every call, so the same code works against either. S2 adds sized creates, OCI images, snapshots and memory-preserving pause/resume; on a v1 organization those features reject with a clear error.

## Standard sizes

On S2, `sizeClass` maps to `config.max_cpus` and `config.max_ram_gb` on create. S2 allows up to 16 vCPUs and 32 GiB per sprite.

| `sizeClass` | S2 | v1 |
| --- | --- | --- |
| `xs` | 1 vCPU / 1 GiB | Fixed shape (8 vCPU) |
| `sm` | 1 vCPU / 2 GiB | Fixed shape (8 vCPU) |
| `md` | 2 vCPU / 4 GiB | Fixed shape (8 vCPU) |
| `lg` | 4 vCPU / 8 GiB | Fixed shape (8 vCPU) |
| `xl` | 8 vCPU / 16 GiB | Fixed shape (8 vCPU) |
| `2xl` | 16 vCPU / 32 GiB | Fixed shape (8 vCPU) |
| `3xl` | `unsupported` (above 16 vCPU / 32 GiB) | `unsupported` |

v1 organizations ignore the size fields and run their fixed shape. Without `sizeClass`, an S2 sprite gets the platform default (8 vCPU / 4 GiB).

## Installation & Setup

```bash
npm install @computesdk/sprites
```

Add your Sprites credentials to a `.env` file:

```bash
SPRITES_TOKEN=your_sprites_token
```

## Usage

```typescript
import { sprites } from '@computesdk/sprites';

const compute = sprites({
  apiKey: process.env.SPRITES_TOKEN,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Sprites!"');
console.log(result.stdout); // "Hello from Sprites!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface SpritesConfig {
  /** Sprites API token - if not provided, will fallback to SPRITES_TOKEN environment variable */
  apiKey?: string;
  /** Base URL for the Sprites API - defaults to https://api.sprites.dev/v1 */
  baseUrl?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** S2 only: the account commands and file calls run as, such as "root" - defaults to the image's user */
  user?: string;
  /** How long a create keeps retrying a 429 rate limit, in ms - defaults to 180000; 0 gives up on the first one */
  rateLimitRetryMs?: number;
}
```

### Supported Operations

| Method | Supported | Notes |
| --- | --- | --- |
| `create` | ✅ | `POST /sprites`. Accepts `sizeClass`, `image` (S2: OCI image via `config.image_url`), `envs` and `timeout`. On S2, an idle sprite suspends (keeping memory and processes) after `timeout`, or 5 minutes, instead of the platform's 30 s warm stop. |
| `getById` | ✅ | Looks up a Sprite by name. |
| `list` | ✅ | Lists all Sprites for the token, except snapshot holders. |
| `destroy` | ✅ | Deletes the Sprite. |
| `runCommand` | ✅ | v1: binary exec stream. S2: WebSocket exec, so long commands that print nothing for minutes aren't cut off; falls back to HTTP exec if a WebSocket can't be opened. Supports `cwd`, `env`, `timeout` and `background`. |
| `getInfo` | ✅ | Includes the sprite's `backend`. |
| `getUrl` | ✅ | Returns the Sprite's public URL (Sprites are created with public auth). |
| `filesystem` | ✅ | v1: native file API. S2: every operation runs over exec, and one whose exec stream is lost (`exec_stream_lost`) runs again, since each is safe to repeat. Files over 8 MiB move in 8 MiB chunks, four at a time. S2 doesn't implement `fs/read` or `fs/list` yet, and its `fs/write` writes files as root, so the exec user can't change them afterwards. |
| `pause` / `resume` | ✅ S2 only | Suspend and start. Memory and running processes are kept. |
| `snapshot` | ✅ S2 only | A checkpoint forked into a stopped holder sprite, so a snapshot outlives its source. `create({ snapshotId })` forks from it. Restores keep the source's size. |

### Lifetime

No limit: a sprite runs until it is destroyed. When idle it suspends rather than ends.

### Notes

- **Long silent commands.** On S2, commands run over WebSocket exec and can stay silent for as long as they need. On v1 they run over HTTP exec, and Node's `fetch` gives up on a response that sends nothing for 300 s, so a v1 command that prints nothing for over 5 minutes fails with `terminated`. Print progress, or run it with `background: true` and poll.
- **Latency.** Opening a WebSocket adds about 50 ms to each S2 command. File operations stay on HTTP exec, which is faster for short calls.
- **Running as another user.** S2 runs commands as the image's default user (`sprite` in the base image). Set `user` to run every command and file call as another account, such as `sprites({ user: 'root' })`, a uid, or `user:group`. An unknown account fails the call. With `user` set, calls on a v1 sprite fail rather than run as the default user.
