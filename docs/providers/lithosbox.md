---
description: >-
  LithosBox provider for ComputeSDK - fast, isolated microVM sandboxes for AI
  agents and untrusted code.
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

# LithosBox

[LithosBox](https://docs.sandbox.lithosai.cloud) provider for [ComputeSDK](https://computesdk.com). Fast, isolated microVM sandboxes for AI agents and untrusted code.

## Installation & Setup

```bash
npm install @computesdk/lithosbox
```

Add your LithosBox API key to a `.env` file:

```bash
LITHOSBOX_API_KEY=your_lithosbox_api_key
```

## Usage

```typescript
import { lithosbox } from '@computesdk/lithosbox'

const compute = lithosbox({
  apiKey: process.env.LITHOSBOX_API_KEY,
})

const sandbox = await compute.sandbox.create()
const result = await sandbox.runCommand('node -v')
console.log(result.stdout)

await sandbox.destroy()
```

A create with no image boots the default sandbox: Debian with Python 3.12 and
Node.js 22, kept warm so it starts fast. Pass `image` to boot any OCI image instead.
The first create of a new image (at a given size) builds it once; this provider
waits for that build and then creates the sandbox.

## Configuration

```typescript
interface LithosBoxConfig {
  /** API key. Falls back to LITHOSBOX_API_KEY, then LITHOSBOX_TOKEN. */
  apiKey?: string
  /** API base URL. Falls back to LITHOSBOX_API_URL, then https://api.sandbox.lithosai.cloud */
  apiUrl?: string
  /** Default image for creates that name none. Omit for the default sandbox. */
  image?: string
  /** Default sandbox lifetime in ms: the platform deletes the sandbox after this long. */
  timeout?: number
  /** How long a create waits for a first-time image build, in ms (default 15 minutes). */
  templateWaitMs?: number
  /** How long a create keeps retrying a 503 "capacity" answer, in ms (default 60 seconds). 0 = fail on the first one. */
  capacityRetryMs?: number
}
```

## Create options

| Option | Maps to |
| --- | --- |
| `image` | The OCI image to boot (default: the default sandbox) |
| `cpus` / `memoryMb` | The sandbox shape (also accepts `vcpus` / `memoryMiB`) |
| `sizeClass` | A standard size, booted at its exact vCPU and memory |
| `diskMiB` | The writable disk size |
| `timeout` | Sandbox lifetime in ms |
| `templateId` / `snapshotId` | Boot from a saved template or snapshot |
| `envs` | Environment variables applied to every command |
| `volumes` | `[{ volume, mountPath }]`: volumes to mount read-write |

## Commands

`runCommand` runs a shell command and returns its output. A command that
sets `timeout`, or that passes `onStdout` / `onStderr`, runs through the
streaming exec API, which has no time limit, kills the command when its
`timeout` passes and delivers output as it is written. `background: true` starts a process that outlives the call.

## Filesystem

`readFile`, `writeFile`, `mkdir`, `readdir`, `exists` and `remove` are supported.
`getUrl({ port })` exposes a port on a public HTTPS URL.

## Volumes

`volume.create({ name, sizeBytes })` makes a persistent volume, sized in whole GiB
(omit `sizeBytes` for the API's default size); `volume.get`, `volume.list` and `volume.delete` manage it.
Mount it when you create a sandbox with `volumes: [{ volume, mountPath }]`. A volume
is attached to one sandbox at a time, read-write, and its data survives the sandbox:
create a new sandbox with the same volume to pick it up again. A sandbox with a
volume cannot be snapshotted or forked.

## Limits

Your plan sets the number of sandboxes you can run at once and the largest
shape you can request; a request above either is refused with a message naming
the limit. See https://docs.sandbox.lithosai.cloud.
