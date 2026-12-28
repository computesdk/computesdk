---
description: >-
  LangSmith provider for ComputeSDK - isolated microVM sandboxes with command
  streaming, files, port URLs, snapshots, templates and stop/start.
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

# LangSmith

[LangSmith](https://docs.langchain.com/langsmith/sandboxes) provider for ComputeSDK. LangSmith sandboxes are isolated microVMs for running agent code. The default one comes with Node.js, Python, Go, Git, Docker and a browser. The adapter uses the official [`langsmith`](https://www.npmjs.com/package/langsmith) SDK.

## Installation & Setup

```bash
npm install @computesdk/langsmith
```

Create an API key in [LangSmith](https://smith.langchain.com) under **Settings > API Keys** and add it to a `.env` file:

```bash
LANGSMITH_API_KEY=your_langsmith_api_key
```

An API key works only on the LangSmith deployment that issued it. If yours is not the default one (`https://api.smith.langchain.com`), also set its API URL:

```bash
LANGSMITH_ENDPOINT=https://eu.api.smith.langchain.com
```

See [cloud regions](https://docs.langchain.com/langsmith/cloud-regions) for the URL of each region. Self-hosted instances use their own URL.

## Usage

```typescript
import { langsmith } from '@computesdk/langsmith';

const compute = langsmith({ apiKey: process.env.LANGSMITH_API_KEY });

const sandbox = await compute.instances.create({ sizeClass: 'md' }); // 2 vCPU / 4 GiB
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hi');
await sandbox.runCommand('python3 -m http.server 8000', { background: true });
console.log(await sandbox.getUrl({ port: 8000 })); // open it in a browser

await sandbox.destroy();
```

### Configuration

```typescript
interface LangSmithConfig {
  /** LangSmith API key. Falls back to LANGSMITH_API_KEY, then LANGCHAIN_API_KEY. */
  apiKey?: string;
  /** API URL of the deployment the key belongs to. Falls back to LANGSMITH_ENDPOINT, then https://api.smith.langchain.com. */
  endpoint?: string;
  /** Workspace to use, for a key that can reach several. Falls back to LANGSMITH_WORKSPACE_ID. */
  workspaceId?: string;
  /** How long create and resume wait for the sandbox to be ready, in ms. Default 120000. */
  readyTimeoutMs?: number;
  /** Shell that runs commands. Default /bin/bash; set /bin/sh for images without bash. */
  shell?: string;
}
```

### Create options

| Option | What it does |
|---|---|
| `sizeClass` | Standard size, `xs` to `2xl`. `xs` gets 1 vCPU / 2 GiB, the least memory LangSmith gives one vCPU. |
| `vcpus`, `memoryMiB`, `diskMiB` | Exact size: up to 16 vCPU and 64 GiB, with 2 to 6 GiB of memory per vCPU. Without a size, a sandbox gets 0.5 vCPU / 2 GiB. The disk cannot be smaller than the snapshot's. |
| `templateId`, `snapshotId` | The snapshot to boot from, by id or name. Without one, LangSmith's built-in image is used. |
| `envs`, `metadata`, `name` | Environment variables for every command, labels, and a name unique in the workspace. |
| `ephemeral` | `true` for a sandbox whose files are discarded when it stops. It cannot be snapshotted. |
| `idleTtlSeconds` | Stop after this long idle, in multiples of 60. Default 600; `0` never stops it. |
| `deleteAfterStopSeconds` | Delete a sandbox this long after it stopped, in multiples of 60. |
| `preserveMemoryOnStop` | Keep memory and running processes across a stop. |
| `restoreMemory`, `architecture`, `proxyConfig`, `mountConfig` | Passed to the LangSmith SDK as they are. |

## Behaviour

- **Lifetime.** A sandbox has no maximum lifetime, and LangSmith has no field for one, so `timeout` on create sets nothing. An idle sandbox stops after `idleTtlSeconds` and wakes on its next command. Its files are kept, but processes end unless it was created with `preserveMemoryOnStop`. LangSmith deletes a sandbox that stays stopped for its retention period.
- **Commands.** Output streams to `onStdout` and `onStderr` as the command prints it. A command without a `timeout` runs until it ends. One that reaches its `timeout` is killed and returns exit code 124. `background: true` starts a command and discards its output. A sandbox can go idle while only a background command runs, so raise `idleTtlSeconds` for long ones.
- **Port URLs.** `getUrl` returns a link that signs a browser in and opens the port. Anyone with the link can use it for 24 hours. It works through a cookie, so it is meant for browsers. For requests from code, use `serviceUrl()` in the `langsmith` SDK. There are no public or `wss` URLs.
- **Pause and resume.** `pause()` stops the sandbox and `resume()` starts it again.
- **Listing.** `list()` returns every sandbox in the workspace, including those not created with ComputeSDK.
- **Not supported.** Volumes, and creating directly from an `image`: build a template from it first.

## Templates and snapshots

A template is a snapshot built from a container image. Build it once, then create sandboxes from it:

```typescript
import type { LangSmithTemplateOptions } from '@computesdk/langsmith';

const options: LangSmithTemplateOptions = { name: 'node-22', image: 'node:22', diskMiB: 8192 };
await compute.template.create(options);
const fromTemplate = await compute.instances.create({ templateId: 'node-22' });
```

A snapshot captures a sandbox's filesystem while it keeps running. Memory and `/dev/shm` are not captured. One snapshot can start any number of sandboxes, and it can be deleted once none of them is left:

```typescript
const snapshot = await compute.snapshot.create(sandbox.instanceId, { name: 'with-deps' });
const copy = await compute.instances.create({ snapshotId: snapshot.id });
```
