---
description: >-
  Zipbox provider for ComputeSDK - long-lived Firecracker Linux machines with
  streamed commands, native file access, public preview URLs and pause/resume.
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

# Zipbox

[Zipbox](https://zipbox.ai) runs long-lived Firecracker Linux machines with root, a desktop and their own
`<name>.zbox.sh` domain. Nothing on a box stops on a clock: it runs until it is paused or deleted.

## Installation & Setup

```bash
npm install @computesdk/zipbox
```

Create an API key at [zipbox.ai](https://zipbox.ai) under **Settings → API keys**:

```bash
export ZIPBOX_API_KEY=zb_your_api_key
```

## Usage

```typescript
import { zipbox } from '@computesdk/zipbox';

const compute = zipbox({});

// Create a box
const box = await compute.instances.create({ sizeClass: 'md' });

// Run a command
const result = await box.runCommand('echo "Hello from Zipbox!"');
console.log(result.stdout);

// Clean up
await box.destroy();
```

### Configuration Options

```typescript
interface ZipboxConfig {
  /** Zipbox API key - if not provided, will use ZIPBOX_API_KEY */
  apiKey?: string;
  /** Control-plane URL - if not provided, will use ZIPBOX_API_URL, then the @zipbox/sdk default */
  apiUrl?: string;
}
```

### Create Options

- `sizeClass`: see [Sizes](#sizes).
- `name`: the box's permanent name and subdomain. Without one, a name is reused from this account's pool (below).
- `timeout`: a delete deadline in milliseconds, 60 seconds or more. The server deletes the box then.
- `envs`: written to `/etc/profile.d`, so every command on the box sees them.

`snapshotId` and `templateId` are refused: Zipbox has no snapshots or templates.

## Commands, files and ports

`runCommand` runs as root through `bash -lc` in `/root/workspace`, with no default deadline; `timeout` kills the
command when it passes. `background: true` starts a job that outlives the connection. Streaming uses Zipbox's exec
stream.

The filesystem uses Zipbox's file API, up to 250 MiB per file. Relative paths start at `/root/workspace`.

`getUrl({ port, label? })` publishes the port at `https://<label>--<name>.zbox.sh`, usually within seconds; the label
defaults to `p<port>`. A private box serves it at `https://<label>.<name>.zbox.sh`, on its tailnet only. Previews have
no token: anyone who can reach the box can open them, so `public: false` is refused. Ports 3000 and 3001 serve the
box's IDE and desktop.

## Pause and lifetime

`pause()` keeps the disk but not memory or running processes (`pauseCapabilities.memory: false`); `resume()` boots
the box back. A paused box bills nothing, and `getInfo()` reports it as `stopped`.

`extendLifetime(ms)` sets the delete deadline to `ms` from now.

## Machine names

A Zipbox machine name is permanent, and an account holds 250. A create without `name` reuses a name from a pool the
account owns, `csdk-<account>-<n>`, picking the lowest `n` with no live box. The pool grows only to the most boxes
alive at once.

## Sizes

| `sizeClass` | Zipbox tier | vCPU / RAM |
|---|---|---|
| `xs`, `sm` | `xs` | 1 / 2 GiB |
| `md` | `s` | 2 / 4 GiB |
| `lg` | `m` | 4 / 8 GiB |

Without `sizeClass`, a box created with an API key is `xs`. `xl` and larger are `unsupported`.
