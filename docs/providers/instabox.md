---
description: >-
  InstaBox provider for ComputeSDK - Firecracker Linux machines with pause/resume,
  disk snapshots, native file access, and public or private port URLs.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
---

# InstaBox

[InstaBox](https://instabox.sh) runs Firecracker Linux machines (Debian 13, amd64) with a persistent `/data` disk.

## Installation & Setup

```bash
npm install @computesdk/instabox
```

Create an API key at [dashboard.instabox.sh/api-keys](https://dashboard.instabox.sh/api-keys):

```bash
export INSTABOX_API_KEY=ibk_your_api_key
```

## Usage

```typescript
import { instabox } from '@computesdk/instabox';

const compute = instabox({});
const machine = await compute.instances.create({ sizeClass: 'lg' });

const result = await machine.runCommand('echo hello');
console.log(result.stdout);

await machine.destroy();
```

### Configuration Options

```typescript
interface InstaboxConfig {
  /** InstaBox API key - if not provided, will use INSTABOX_API_KEY */
  apiKey?: string;
  /** API base URL - if not provided, will use INSTABOX_API_URL, then https://api.instabox.sh */
  apiUrl?: string;
  /** 'free': declares the Free plan's 2-hour max run as the maximum lifetime */
  lifetimePlan?: 'free';
}
```

### Create Options

- `sizeClass`: see [Sizes](#sizes). Or pass InstaBox's own `vcpus` and `memMiB` instead.
- `templateId`: an InstaBox template, such as `universal` or `ci`. Defaults to `agent-browser`.
- `snapshotId`: a snapshot ID (`sn_...`) or name to start from.
- `name`, `metadata`: the machine's name and string metadata.
- `envs`: environment variables for commands run through this instance object.
- `keepAwake: true`: turns off auto-suspend (not on the free plan).

## Commands, files and ports

`runCommand` runs through `bash -lc` and waits up to 10 minutes. `background: true` starts a detached job
with no time limit. Foreground commands use native streaming, including callers that
only need the final result. If the service falls back to a buffered response and
truncates it, the SDK reports an error.

The filesystem uses InstaBox's file API. Relative paths start at `/data/home`.

`getUrl({ port })` publishes a new port as a public `https` URL; a port that is already published keeps its
access. `public: true` makes it public. With `public: false` the port is private and the URL carries its token;
InstaBox shows the token only once, so a second call needs `newToken: true`, which replaces the old token.

## Snapshots, pause and templates

`pause()` suspends the machine with its memory and programs; `resume()` brings them back
(`provider.instances.pause.memory: true`). `getInfo()` reports a paused machine as `stopped`.

`snapshot.create(instanceId, { name })` saves the system disk and `/data`, but not memory or running programs.
The machine keeps running. The snapshot is ready later; use `snapshot.waitUntilReady()`.
`snapshot.capabilities` is
`{ scope: 'rootfs', memory: false, destroysSource: false, source: 'kept', fork: true, readiness: 'eventual' }`.

`template.list()` lists InstaBox's templates. Accounts can't build or delete them, so `template.create()` and
`template.delete()` throw; use snapshots instead.

## Lifetime

No limit: a sandbox has no lifetime timeout (since SDK 0.6.0). An idle one pauses; it is deleted only by `destroy()`.

## Sizes

`@computesdk/instabox/metadata` exports the standard sizes and lifecycle declarations
without loading the InstaBox client. The hosted account's `allowedSpecs` determines
which sizes it can create. The native `diskGiB` option must match the size's data disk
on the hosted service.

| `sizeClass` | vCPU / RAM |
|---|---|
| `md` | 2 / 4 GiB |
| `lg` | 4 / 8 GiB |
| `xl` | 8 / 16 GiB |
| `2xl` | 16 / 32 GiB |
| `3xl` | 32 / 64 GiB |

`xs` and `sm` are `unsupported` because InstaBox has no 1 vCPU size. `sizeClass` with `vcpus` or `memMiB` is a
`conflict`. Sizes depend on your plan; the free plan only has 4 / 8 GiB.
