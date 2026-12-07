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
| `timeout` (ms) | `timeoutSeconds`: the sandbox is deleted this long after create (at most 24 hours) |
| `metadata` | `metadata` (16 string values) |
| `envs` | applied to every command (the API takes environment per command) |
| `sizeClass: 'md'` | `size: 'x64-2x'` |

## Sizes

One size: `x64-2x`, 2 vCPU / 4 GiB memory / 20 GiB disk, which is the standard `md`. Other size classes are `unsupported`.

## Behaviour

- `create()` answers at once with the sandbox `starting`. It is usually ready in under a second. When every host is busy a host has to start, and `create()` retries a `503` (no capacity yet) for up to 3 minutes with the same `Idempotency-Key`, so a retry never makes a second sandbox.
- `runCommand()` runs with `bash -lc` as root. The API holds a command sent to a starting sandbox until it is ready. A command still running after 45 seconds is polled until it finishes, up to its `timeout` (default 300 s, at most 600 s). stdout and stderr are each capped at 128 KB.
- `readFile` / `writeFile` go through the API's files endpoint (up to 100 MB). `mkdir`, `readdir`, `exists` and `remove` run commands.

## Limitations

- `getUrl()` is not supported: sandboxes do not expose ports yet.
- No streaming output: `runCommand` returns when the command finishes.
- Beta limits per organization: 10 sandboxes running at once and 30 creates a minute.
