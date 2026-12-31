---
description: >-
  KookaBox provider for ComputeSDK - Linux boxes for AI agents and untrusted
  code, with live output, pause and resume, snapshots, and port URLs.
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

# KookaBox

[KookaBox](https://kookabox.dev) provider for ComputeSDK - Linux boxes for AI agents and untrusted code, with live output, background processes, pause and resume with memory kept, snapshots, and public or private port URLs.

## Installation & Setup

```bash
npm install @computesdk/kookabox
```

It needs Node.js 22.12 or later. [Sign up](https://app.kookabox.dev), create an API key at [app.kookabox.dev/keys](https://app.kookabox.dev/keys), and set it in your environment:

```bash
KOOKABOX_API_KEY=your_kookabox_api_key
```

## Usage

```typescript
import { kookabox } from '@computesdk/kookabox';

const compute = kookabox({ apiKey: process.env.KOOKABOX_API_KEY });

const sandbox = await compute.instances.create({ sizeClass: 'xs' });

const result = await sandbox.runCommand('python3 -c "print(6 * 7)"');
console.log(result.stdout); // 42

await sandbox.destroy();
```

### Configuration Options

```typescript
interface KookaboxConfig {
  /** KookaBox API key. Default: KOOKABOX_API_KEY */
  apiKey?: string;
  /** API address. Default: KOOKABOX_API_URL, then https://api.kookabox.dev */
  apiUrl?: string;
  /** Lifetime in ms for boxes created without `timeout`. Default: no limit */
  timeout?: number;
  /** What happens at the end of the lifetime. 'stop' keeps the box and its files. Default: 'delete' */
  onTimeout?: 'delete' | 'stop';
}
```

## Create options

| Option | What it does |
|---|---|
| `sizeClass` | `xs` 1 vCPU / 1 GiB, `sm` 1 / 2, `md` 2 / 4, `lg` 4 / 8. Larger sizes are `unsupported` |
| `cpu`, `memoryMb`, `diskMb` | KookaBox's own sizes. `cpu` and `memoryMb` with `sizeClass` are a `conflict` |
| `templateId` | A [KookaBox image](https://docs.kookabox.dev/good-to-know/image-marketplace), such as `browser`. Default: `base`, with Node.js, Python and git. `template.list()` returns all of them |
| `snapshotId` | One of your snapshots, instead of an image |
| `isolation` | `'gvisor'` (default), or `'microvm'` for a box with its own Linux kernel, where `sudo`, `apt` and Docker work |
| `envs` | Environment variables for everything in the box, stored encrypted |
| `timeout` | Lifetime in ms, at least 1 minute |
| `sleepAfterSeconds` | Puts the box to sleep after this long without use |

`packages`, `repo`, `startCommand`, `wakeOnVisit`, `network`, `privatePreviews`, `protectedSites` and `spendLimit` work as in the [KookaBox SDK](https://docs.kookabox.dev/start/typescript-sdk/boxes).

`image` takes the same names as `templateId`. Public container images, such as `node:24`, are refused.

## Commands and processes

- Commands run in `/workspace` as the user `sandbox`, for up to 15 minutes. At the limit, the result has `timedOut: true` and exit code 124.
- A result holds about the last 4 MB of each stream. With more output, `truncated` is `true`, and `stdoutBytes` and `stderrBytes` count all of it. `onStdout` and `onStderr` receive everything.
- `background: true` and `startProcess` have no time limit. `kill` sends `SIGTERM`, `SIGINT` or `SIGKILL`.
- Up to 16 commands can run at the same time in one box.

## Port URLs

Every port has an `https` URL. Your server must listen on `0.0.0.0`. In a browser, visitors first see a page that says a KookaBox user made the app; programs skip it with the header `X-Kookabox-Skip-Warning: 1`.

Access belongs to the whole box, not to one port. `getUrl({ port, public: false })` makes all its URLs private and returns one with the key in it, and `public: true` opens them again. `newToken: true` replaces the key of a private box, and every URL with the old key stops working. On a public box it throws, unless you also pass `public: false`.

## Lifetime, sleep and pause

- **Lifetime:** a box has none unless you set `timeout`. `extendLifetime(ms)` moves the end later.
- **Sleep:** a box without use can fall asleep, and the next command or file call wakes it. In the free preview this is always on: after 15 minutes, or up to 1 hour with `sleepAfterSeconds`. A background process that only waits doesn't count as use.
- **Pause:** `pause()` keeps files, processes and memory, and `resume()` goes on from there. After a restart of the server, only the files are left. The same goes for sleep.
- **Status:** `getInfo()` reports paused, sleeping and stopped boxes as `stopped`. `metadata.state` says which it is.

## Snapshots

`snapshot.create()` saves all files, but not processes, memory or `envs`. The box stands still for a moment, then goes on. Wait with `snapshot.waitUntilReady()` before you start boxes from it. You can delete a snapshot once the boxes that were made from it are gone.

## Limits

- Boxes run in Sydney, Australia.
- The [free preview](https://docs.kookabox.dev/good-to-know/limits) allows 2 running boxes with 2 GB of memory in total, and up to 1 vCPU each, so `xs` and `sm`.
- There are no template builds, GPUs, volumes or egress routing. Use a snapshot in place of a template.
