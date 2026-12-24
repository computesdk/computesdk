---
description: >-
  PandaStack provider for ComputeSDK - Firecracker microVM sandboxes with
  streamed commands, files, preview URLs, pause and memory snapshots.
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

# PandaStack

[PandaStack](https://www.pandastack.ai) provider for ComputeSDK. Each sandbox is its own Firecracker microVM.

## Installation & Setup

```bash
npm install @computesdk/pandastack
```

Create an API key in the [PandaStack dashboard](https://app.pandastack.ai) and add it to a `.env` file:

```bash
PANDASTACK_API_KEY=your_pandastack_api_key
```

## Usage

```typescript
import { pandastack } from '@computesdk/pandastack';

const compute = pandastack({
  apiKey: process.env.PANDASTACK_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create({ timeout: 10 * 60 * 1000 });

// Run a command
const result = await sandbox.runCommand('python3 -c "print(1 + 1)"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface PandaStackConfig {
  /** API key - if not provided, will use PANDASTACK_API_KEY */
  apiKey?: string;
  /** API URL - if not provided, will use PANDASTACK_API, then https://api.pandastack.ai */
  apiUrl?: string;
  /** Template when a create names none - default `code-interpreter` */
  template?: string;
  /** Lifetime in ms when a create gives no `timeout` - default 1 hour */
  timeout?: number;
  /** Your plan (`free`, `pro` or `team`), to declare its longest lifetime - default `free` */
  lifetimePlan?: string;
}
```

### Create Options

- `templateId` (or `image`): a PandaStack template name. `code-interpreter` (the default) has 2 GiB of memory,
  `base` 4 GiB; both have Python and Node. The template sets CPU and memory, so `sizeClass` is not supported.
- `timeout`: the deadline, counted from the create. At most 1 hour on Free, 7 days on Pro, 30 days on Team.
- `snapshotId`: start from a snapshot.
- `envs`: environment variables for every command. They are kept in `/etc/computesdk.env` inside the sandbox.
- `name` and `metadata`: stored as text.

## Commands, files and URLs

`runCommand` streams, so `onStdout` and `onStderr` fire while the command runs. It has no time limit of its own;
with a `timeout`, PandaStack stops the command at the deadline and the exit code is 124. At most 10 commands run
at once in one sandbox.

`filesystem.writeFile` takes up to 32 MiB.

`getUrl({ port })` is public for the sandbox's whole life, with no token: whoever knows the URL can open it. The
server must listen on `0.0.0.0`.

`instances.list()` leaves out the sandboxes behind your PandaStack apps and databases.

## Pause and Snapshots

`pause()` stops the sandbox's CPUs and keeps its memory and programs; `resume()` goes on where it was. The deadline
does not move.

`snapshot.create(instanceId)` saves memory and disk while the sandbox runs on. Every sandbox made from it starts with
the same programs running. Taking a snapshot, and the first sandbox made from it, can each take about a minute; the next
ones start in a few seconds.

## Limits

- A sandbox's deadline cannot be extended. It may end up to half a minute after it.
- Volumes are not supported through this provider.
