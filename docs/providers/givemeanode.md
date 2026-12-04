---
description: >-
  SFCompute (formerly GiveMeANode) for ComputeSDK - very fast microVM sandboxes,
  from any digest-pinned container image or from SFCompute's curated images, with
  templates and snapshots for starting many at once.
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

# SFCompute (formerly GiveMeANode)

[SFCompute](https://givemeanode.com) provider for ComputeSDK. Very fast
microVM sandboxes. GiveMeANode is now SFCompute; the `@computesdk/givemeanode`
package, the `givemeanode` export, the `GMN_*` variables and the `gman` CLI keep
the original name, and the router accepts `givemeanode` as an alias for
`sfcompute`.

## Start with the router

[Install the CLI](../getting-started/installation.md#cli), then create a sandbox pinned to SFCompute:

```bash
compute new sfcompute
```

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own SFCompute key.

To call SFCompute directly from your own code with your own credentials, use the adapter package below.

## Lifecycle

Snapshot capabilities declare whole-rootfs and memory preservation with the source kept. Restore with `snapshotId`; see [snapshot semantics and cleanup](../reference/compute.md#snapshot-capabilities).

## Installation & Setup

```bash
npm install @computesdk/givemeanode
```

Add your SFCompute credentials to a `.env` file:

```bash
GMN_TOKEN=your_sfcompute_service_token
# Optional. Defaults to us-west-2 - set this to the endpoint nearest your
# workload.
GMN_API_HOST=https://api.use1.givemeanode.com
```

Mint the token from [/team](https://givemeanode.com/team) or the CLI. It is
shown once:

```bash
gman token create --name computesdk --workspace my-workspace
```

## Usage

```typescript
import { givemeanode } from '@computesdk/givemeanode'

const compute = givemeanode({
  apiKey: process.env.GMN_TOKEN,
})

const sandbox = await compute.instances.create()

const result = await sandbox.runCommand('node -v')
console.log(result.stdout) // v24.19.0

await sandbox.destroy()
```

## Configuration

| Option | Type | Default | Description |
|---|---|---|---|
| `apiKey` | `string` | `GMN_TOKEN` | The `gmnt_` org service token. |
| `baseUrl` | `string` | `GMN_API_HOST`, else `https://api.givemeanode.com` | Which regional endpoint to use. |
| `fastToken` | `'absorb' \| 'prime' \| 'off'` | `'absorb'` | How to use the signed credential. |
| `transport` | `'auto' \| 'http2' \| 'fetch'` | `'auto'` | One HTTP/2 session for every request on Node; `fetch` elsewhere or on request. |
| `warm` | `'connect' \| 'prime' \| 'off'` | `'connect'` | Open the session at construction, also pay the prime, or do nothing until the first request. |
| `connectTimeout` | `number` | `10000` | How long opening the HTTP/2 session may take, in ms. |
| `ramGib` | `number` | `2` | Guest memory in GiB. |
| `egress` | `'open' \| 'none'` | account default | Whether the guest can reach the network. |
| `execRetries` | `number` | `1` | Retries for an undelivered command. |
| `timeout` | `number` | `120000` | Per-request timeout in milliseconds. |

## Standard sizes

`sizeClass` picks one of SFCompute's listed instance types
([Sizes](https://givemeanode.com/docs#sandbox-sizes)) through the native
`size` field. Each class takes the smallest type that meets both its vCPU and
RAM; `sandbox.sizing.resolved` reports the type's real shape.

| `sizeClass` | SFCompute `size` | Resolved shape |
|---|---|---|
| `sm` | `sandbox-sm` | 1 vCPU / 2 GiB |
| `lg` | `sandbox-md` | 4 vCPU / 8 GiB |
| `xl` | `sandbox-lg` | 8 vCPU / 32 GiB |
| `2xl` | `sandbox-xl` | 16 vCPU / 64 GiB |

```typescript
const sandbox = await compute.instances.create({ sizeClass: 'xl' })
console.log(sandbox.sizing.resolved) // { vcpus: 8, memoryMiB: 32768 }
```

- `xs` boots `sandbox-sm` like `sm` (vCPU picks the size; the extra RAM is
  recorded in `sizing.resolved`).
- `md` and `3xl` are `unsupported`: there is no 2 vCPU type, and nothing
  above 16 vCPU.
- A container `image` is baked at the class size; a curated `image` or
  `templateId` (`sbx-min`) is created at it.
- `snapshotId`, or a `templateId` starting with `env-`, is `unsupported`: a
  fork inherits the size its snapshot was baked with.
- `sizeClass` cannot be combined with `size`, `ramGib`, `ram_gib`, `cpus`,
  `vcpus`, `resources` or a memory field (`InstanceSizeError('conflict')`).
  A `ramGib` in the provider config is ignored for a sized create.
- Your account's `sandbox_vcpus` limit starts at 4, so `xl` and `2xl` need a
  limit raise from SFCompute.

## Container images

Pass any container image by digest:

```typescript
const sandbox = await compute.instances.create({
  image: 'ghcr.io/acme/task@sha256:abc...',
})
```

Or prepare it once and start many sandboxes from it, which is much faster
per sandbox:

```typescript
const template = await compute.template.create({
  image: 'ghcr.io/acme/task@sha256:abc...',
})
const a = await compute.instances.create({ templateId: template.id })
const b = await compute.instances.create({ templateId: template.id })
```

- **The reference must be digest-pinned.** A tag is refused: it can be
  moved to point at different bytes, and the prepared image is cached under
  the image's identity, so a tag would eventually start a sandbox from
  content that no longer answers to that name. Read a digest with
  `docker buildx imagetools inspect <ref>` or `crane digest <ref>`.
- **Write the registry host in full**, so it is unambiguous which registry
  to authenticate to.
- **The first sandbox from a new image is slow**; every one after it is
  fast. The provider prepares a given image only once per process and
  shares the result, so starting N sandboxes from one image does not
  prepare it N times.

SFCompute's curated images are also available by name: `sbx-base` (the
default: python3, node 24, git, curl, a compiler), `sbx-min`, `sbx-task`.
Anything containing `@sha256:` is treated as a container image; anything
else as a curated name.

## The signed credential

Authenticating a request costs a round trip that presenting a signed
credential does not. SFCompute hands one back on the response to any
request made with your token, and this provider presents it automatically:
nothing to configure, nothing new to store, and a fallback to the ordinary
token on any failure.

By default (`fastToken: 'absorb'`) the first request of a process pays
the ordinary cost and its response carries the credential for everything
after it; the door validates the ordinary token from memory, so a cold
burst pays no authentication read. Set `fastToken: 'prime'` to pay one
warm-up request per process, single-flighted, before the first create -
it is a workspace listing that crosses to the database, about 115 ms on
the us-east door.

```typescript
const compute = givemeanode({
  apiKey: process.env.GMN_TOKEN,
  fastToken: 'prime',
})
```

A signed credential is valid for its own lifetime regardless of what
happens to the token behind it, so revoking a token stops anything new at
once, but a credential already issued keeps working until it expires.

## One connection for a burst

On Node the provider speaks HTTP/2 to the door: one session per provider,
every request a stream on it, opened when the provider is constructed.
Starting 100 sandboxes at once over `fetch` opens 100 TLS connections whose
handshakes a single-threaded runtime performs one after another; over one
session the same burst measured a 40 ms median time-to-interactive against
211 ms (us-east-1 to the us-east door). `fetch` remains the fallback where
`node:http2` is not available or a session cannot be opened; set
`transport: 'fetch'` to never open one.

Construction sends nothing on the session: the token first leaves the
process with the first operation. `warm: 'prime'` pays the signed
credential's warm-up at construction; `warm: 'off'` opens nothing until
the first request. An idle session does not keep the process alive.

## Snapshots

```typescript
const snapshot = await compute.snapshot.create(sandbox.instanceId)
const copy = await compute.instances.create({ snapshotId: snapshot.id })
```

This is the fastest way to get N copies of a prepared environment.

## Preview URLs

`getUrl({ port })` returns a public HTTPS URL that reaches a server
running inside the sandbox:

```typescript
await sandbox.runCommand('sh', ['-c', 'cd app && (npm run dev > /tmp/dev.log 2>&1 &)'])
const url = await sandbox.getUrl({ port: 3000 })
```

Three things decide whether it works:

- **The server listens on the sandbox's loopback.** `127.0.0.1:3000` is
  what dev servers bind by default and is exactly right. The host reaches
  in over vsock and the guest dials its own loopback, so no packet
  arrives on the guest's network interface, and a sandbox prepared with
  `egress: 'none'` serves a preview URL all the same.
- **The server outlives the command that started it.** `runCommand` waits
  for its command's output to end, so `npm run dev &` on its own holds
  the call open until its deadline and then dies with it. Redirect the
  output, as above.
- **The URL is the secret.** The hostname carries an unguessable
  capability, so treat it like a password. It expires (24 hours by
  default) and dies with the sandbox; `unexposePort(sandbox, port)`
  closes it sooner.

The call is idempotent per port, so the same port returns the same URL
with a refreshed expiry and there is nothing to cache. Streaming, SSE and
WebSocket all pass through; `protocol: 'wss'` returns the same URL with
the scheme swapped.

## Features

| Feature | Supported |
|---|---|
| Create / get / list / destroy | yes |
| Run commands (cwd, env, background, timeout) | yes |
| Filesystem operations | yes |
| Templates from a container image | yes |
| Snapshots | yes |
| Preview URLs (`getUrl`) | yes |

## Limitations

- **A preview URL is HTTP(S) only, and it is a preview rather than a
  CDN.** Requests ride one proxy hop, which suits a dev server or an API
  you are testing and not production traffic. A raw TCP port cannot be
  exposed.
- **Container images must be digest-pinned and registry-qualified**, and
  the first sandbox from a new one is slow.
- **`writeFile` is bounded** by the guest's ARG_MAX, around 1.5 MB of
  content, because the content travels as one argument.
- **Regional endpoints are not interchangeable.** Set `baseUrl` to the one
  nearest your workload.
