# @computesdk/buildpulse

[BuildPulse](https://buildpulse.io) provider for ComputeSDK: private Linux microVMs for AI agents, started from the same image as BuildPulse's GitHub Actions runners, so an agent runs a repository's tests the way its CI does.

## Installation

```bash
npm install @computesdk/buildpulse
```

## Setup

1. In your BuildPulse organization's settings, create an API token with the `sandbox:write` scope. Tokens start with `bp_`.
2. Set the environment variable:

```bash
export BUILDPULSE_API_KEY=bp_your_token
```

## Usage

```typescript
import { compute } from 'computesdk';
import { buildpulse } from '@computesdk/buildpulse';

compute.setConfig({
  provider: buildpulse({ apiKey: process.env.BUILDPULSE_API_KEY }),
});

const sandbox = await compute.instances.create();

// No need to wait for ready: the first command waits for the sandbox.
const result = await sandbox.runCommand('node -v && python3 --version');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/root/hello.txt', 'hi');
console.log(await sandbox.filesystem.readFile('/root/hello.txt'));

await sandbox.destroy();
```

## Configuration

```typescript
interface BuildPulseConfig {
  /** API token (bp_..., sandbox:write scope). Falls back to BUILDPULSE_API_KEY. */
  apiKey?: string;
  /** API base URL. Falls back to BUILDPULSE_API_URL, then https://platform.buildpulse.io. */
  baseUrl?: string;
}
```

Create options:

| Option | Maps to |
| --- | --- |
| `name` | the sandbox's `name` (64 characters) |
| `templateId` | `template` (`default` is the CI runner image) |
| `timeout` (ms) | `timeoutSeconds`: the sandbox is deleted this long after create (sent as given; BuildPulse runs a sandbox at most 24 hours continuously) |
| `metadata` | `metadata` (16 string values) |
| `envs` | applied to every command (the API takes environment per command) |
| `sizeClass: 'md'` | `size: 'x64-2x'` |
| `snapshotId` | `snapshotId`: start from a snapshot (it sets the template and size) |

## Lifetime

A sandbox is deleted `timeout` after create. The adapter sends the `timeout` as given; BuildPulse runs a sandbox at most 24 hours continuously, so the declared maximum is 24 hours. BuildPulse cannot lengthen the lifetime, so `extendLifetime` is not available.

## Sizes

One size: `x64-2x`, 2 vCPU / 4 GiB memory / 20 GiB disk, which is the standard `md`. Other size classes are `unsupported`.

## Behaviour

- `create()` answers at once with the sandbox `starting`. It is usually ready in under a second. When every host is busy a host has to start, and `create()` retries a `503` (no capacity yet) for up to 3 minutes with the same `Idempotency-Key`, so a retry never makes a second sandbox.
- `runCommand()` runs with `bash -lc` as root. The API holds a command sent to a starting sandbox until it is ready. A command still running after 45 seconds is polled until it finishes, up to its `timeout` (default 300 s, at most 600 s). stdout and stderr are each capped at 128 KB.
- `readFile` / `writeFile` go through the API's files endpoint (up to 100 MB). `mkdir`, `readdir`, `exists` and `remove` run commands.

## Port URLs

`getUrl({ port })` returns an HTTPS URL that proxies to the port inside the sandbox, for HTTP and WebSocket.

```typescript
await sandbox.runCommand('nohup python3 -m http.server 3000 >/tmp/http.log 2>&1 &');

const url = await sandbox.getUrl({ port: 3000 });            // signed: https://3000-<id>.../?bp_preview=<token>
const pub = await sandbox.getUrl({ port: 3000, public: true }); // no token: anyone with the URL can open it
const ws = await sandbox.getUrl({ port: 3000, protocol: 'wss' });
```

- The default is a signed URL. Its token rides in `?bp_preview=`, so the URL opens as is: a browser gets a cookie and a redirect that drops the token from the address bar, and a program can keep the query parameter or send the token as the `X-BP-Preview-Token` header. Without the token the URL answers `401`.
- `public: true` makes the port reachable by anyone with the URL, with no token.
- A URL lasts 24 hours. The same sandbox handle returns the same signed URL again while at least an hour of it is left; the API allows 50 live URLs per sandbox.
- `newToken: true` makes a new signed URL and revokes the port's earlier signed URLs, so links handed out before stop working within about 2 seconds.
- Through the URL a paused sandbox answers `503` and a port with nothing listening `502`. The sandbox's egress policy does not apply to preview traffic.

## Snapshots

```typescript
const provider = buildpulse({});
const sandbox = await provider.instances.create();
await sandbox.runCommand('cd /root && git clone https://github.com/org/app && cd app && npm ci');

const snapshot = await provider.snapshot.create(sandbox.instanceId, { name: 'deps' });
await provider.snapshot.waitUntilReady(snapshot.id); // create waits 45 s; this covers the rest

const fork = await provider.instances.create({ snapshotId: snapshot.id });
```

- A snapshot keeps the root disk and memory: a sandbox started from it resumes its running processes, in about half a second on a host that has it. The source pauses about 30 seconds while its memory is written, then carries on.
- `scope: 'disk'` keeps the disk alone (`memory: false`): files and installed packages are kept, processes are not, and sandboxes boot fresh from it in 1 to 2 seconds. The source pauses about 1 second.
- One snapshot can start many sandboxes. Deleting the source sandbox keeps its snapshots, and deleting a snapshot leaves sandboxes started from it running.
- `create()` waits up to 45 seconds for the snapshot to be ready; `metadata.state` says `creating` if it is not, and `waitUntilReady()` waits for the rest. A create from a snapshot that is still being made is retried until it is ready.
- `list({ instanceId })` lists one source sandbox's snapshots. A snapshot is deleted 30 days after it is made unless you delete it first.
- Snapshot storage is free during the beta. Limits per organization: 10 snapshots, 20 GiB in all, 8 GiB each.

## Limitations

- No streaming output: `runCommand` returns when the command finishes.
- Beta limits per organization: 10 sandboxes running at once and 30 creates a minute.
