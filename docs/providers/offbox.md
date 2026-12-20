---
description: >-
  Offbox provider for ComputeSDK - sandboxes that sleep with their
  memory and wake on the next command, with streamed commands, files, share
  links and disk snapshots.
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

# Offbox

[Offbox](https://offbox.sh) provider for ComputeSDK. An idle
sandbox sleeps with its memory and programs, and wakes on its next command.

## Installation & Setup

```bash
npm install @computesdk/offbox
```

Create an API token in the [Offbox dashboard](https://app.offbox.sh) under Settings, and add it to a `.env` file:

```bash
OFFBOX_API_KEY=your_offbox_api_token
```

## Usage

```typescript
import { offbox } from '@computesdk/offbox';

const compute = offbox({
  apiKey: process.env.OFFBOX_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create({ sizeClass: 'md' });

// Run a command
const result = await sandbox.runCommand('echo "Hello from Offbox!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface OffboxConfig {
  /** Offbox API token - if not provided, will use OFFBOX_API_KEY, then OFFBOX_TOKEN */
  apiKey?: string;
  /** Control plane URL - if not provided, will use OFFBOX_API_URL, then https://app.offbox.sh */
  apiUrl?: string;
  /** Project sandboxes are created in and listed from - OFFBOX_PROJECT, then `computesdk` */
  project?: string;
  /** Host pool: `shared` or one of your organisation's own - OFFBOX_POOL */
  pool?: string;
  /** Image when a create names none - OFFBOX_IMAGE, then Offbox's workspace image */
  image?: string;
  /** Sleep after this long idle, in ms - default 15 minutes */
  idleTimeoutMs?: number;
  /** How long a create or resume waits for the machine, in ms - default 180000 */
  readyTimeoutMs?: number;
}
```

### Create Options

- `sizeClass`: `xs` to `2xl`, each as its exact shape. Or Offbox's own `size` (`small` 1 vCPU / 4 GiB,
  `standard` 2 / 8, `large` 4 / 16, `xlarge` 8 / 32), or `cpus` with `memoryMb`. `diskGb` sets the disk (default 40).
- `image` or `templateId`: an OCI image to boot. The default has Ubuntu, git, Node and Python.
- `snapshotId`: a snapshot id or name to start the disk from.
- `envs`: environment variables for every command.
- `name`: the sandbox's name, a DNS label. Generated when left out.

## Commands, files and URLs

`runCommand` streams output while the command runs, so `onStdout` and `onStderr` fire live. A command runs
in a login shell and stops at its `timeout` (default 5 minutes, at most one hour) with exit code 124.
`background: true` starts it detached.

Files go through Offbox's file API. Relative paths start at the machine's checkout.

`getUrl({ port })` makes a share link: anyone with it reaches the port without signing in, for 30 days or
until the sandbox is destroyed. `newToken: true` makes a new link and revokes the old one.

## Pause and Snapshots

`pause()` puts the machine to sleep with its memory and disk; it then uses no compute. `resume()`, or any
command, wakes it with its programs running (`pause.memory: true`).

`snapshot.create(instanceId, { name })` copies the disk while the machine runs on. Memory is not saved, so a
sandbox made from it boots cold. One snapshot starts any number of sandboxes. Wait for a pending snapshot
with `snapshot.waitUntilReady()`.

## Lifetime

No limit unless asked: without a `timeout` a sandbox runs until it is destroyed. With one, Offbox removes it
that long after it was created, asleep or not (up to 30 days; a longer `timeout` asks for no limit). An idle
sandbox sleeps and wakes on use, which does not pause its `timeout`.

## Limits

- Your plan caps how many machines run at once; past it, a create fails with HTTP 429.
- Sandboxes in sealed pools take no commands or files through the API.
- Network policies are not supported.
