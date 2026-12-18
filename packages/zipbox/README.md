# @computesdk/zipbox

Zipbox provider for ComputeSDK: long-lived Firecracker Linux machines with root, a desktop and their own
`<name>.zbox.sh` domain. Commands stream their output, files move through Zipbox's file API, any port gets a public
HTTPS URL, and a box pauses with its disk and bills nothing while paused.

## Installation

```bash
npm install @computesdk/zipbox
```

## Setup

1. Create an API key at [zipbox.ai](https://zipbox.ai) under **Settings → API keys**
2. Set the environment variable:

```bash
export ZIPBOX_API_KEY=zb_your_api_key
```

## Quick Start

```typescript
import { zipbox } from '@computesdk/zipbox';

const compute = zipbox({});
const box = await compute.instances.create({ sizeClass: 'md' }); // Zipbox tier s: 2 vCPU / 4 GiB

const result = await box.runCommand('uname -a');
console.log(result.stdout);

await box.filesystem.writeFile('hello.txt', 'hi'); // /root/workspace/hello.txt
await box.runCommand('python3 -m http.server 8000 --bind 127.0.0.1', { background: true });
const url = await box.getUrl({ port: 8000 }); // https://p8000--<name>.zbox.sh

await box.destroy();
```

## Configuration

| Option | Environment variable | Default |
|---|---|---|
| `apiKey` | `ZIPBOX_API_KEY` | |
| `apiUrl` | `ZIPBOX_API_URL` | the `@zipbox/sdk` default |

## Features

- Commands run as root through `bash -lc` in `/root/workspace`, with `cwd`, `env` and `timeout`. Nothing has a
  default deadline. `background: true` starts a job that outlives the connection.
- Streamed output (`onStdout` / `onStderr`) from Zipbox's exec stream, which re-attaches by itself after a drop.
- Native file API: read, write, mkdir, list, exists and remove, up to 250 MiB per file. Relative paths start at
  `/root/workspace`.
- `getUrl({ port, label? })` publishes the port at `https://<label>--<name>.zbox.sh`, usually within seconds (the
  label defaults to `p<port>`). Anyone with the URL can open it. A private box serves it at
  `https://<label>.<name>.zbox.sh`, on its tailnet only. Ports 3000 and 3001 serve the box's IDE and desktop.
- `pause()` keeps the disk, not memory or running processes; `resume()` boots the box back. A paused box bills
  nothing.
- `create({ timeout })` sets a delete deadline (60 seconds or more): the server deletes the box then, with no
  client connected. `extendLifetime(ms)` moves it. Without one, a box runs until it is paused or destroyed.
- `create({ envs })` writes the variables to `/etc/profile.d`, so every command on the box sees them.

## Machine names

A Zipbox machine name is permanent: deleting the box keeps the name, and an account holds 250 of them. A create
without `name` therefore takes a name from a pool this account owns, `csdk-<account>-<n>`, using the lowest `n` with no
live box, so creating and destroying boxes reuses names instead of using the account up. The pool grows only to the
most boxes you have alive at once. Pass `name` to pick one yourself.

## Sizes

| `sizeClass` | Zipbox tier | vCPU / RAM |
|---|---|---|
| `xs`, `sm` | `xs` | 1 / 2 GiB |
| `md` | `s` | 2 / 4 GiB |
| `lg` | `m` | 4 / 8 GiB |

Without `sizeClass`, a box created with an API key is `xs`. `xl` and larger are `unsupported`: Zipbox's next tier,
`l`, is 6 vCPU / 16 GiB.

## Limitations

- No snapshots or templates: `snapshotId` and `templateId` are refused. Reuse a box by name instead.
- Preview URLs carry no token, so `getUrl({ public: false })` is refused.
