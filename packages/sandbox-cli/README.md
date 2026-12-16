# @computesdk/sandbox-cli

[sandbox-cli](https://github.com/Amitgb14/sandbox-cli) provider for ComputeSDK.

sandbox-cli runs every sandbox as a microVM with its own kernel, behind one HTTP
API that is the same in three places: on a Mac (the native macOS `container`
runtime), on a Linux machine you control (Firecracker under KVM), and in the
cloud. This provider talks to that API with `fetch`; it has no other
dependency.

## Installation

```bash
npm install @computesdk/sandbox-cli
```

## Setup

Point the provider at a `sandboxd` (one machine) or a `sandbox-gateway` (many
machines) and give it a token:

```bash
export SANDBOX_ENDPOINT=https://sandbox.example.com
export SANDBOX_TOKEN=your_token
# on a gateway, optionally the organization to act in
export SANDBOX_ORG=your_org
```

These are the same variables the `sandbox-cli` command and its SDKs read.

The endpoint must be `https://`, except for a sandboxd on the same machine:
plain `http://` is accepted only to `127.0.0.1`, `::1` or `localhost`, since every
request carries the token.

## Usage

```typescript
import { sandboxCli } from '@computesdk/sandbox-cli';

const compute = sandboxCli({
  endpoint: process.env.SANDBOX_ENDPOINT,
  token: process.env.SANDBOX_TOKEN,
});

// Create a sandbox: resolves once the VM is booted and running
const sandbox = await compute.sandbox.create();

// Run a command
const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

// Live output
await sandbox.runCommand('for i in 1 2 3; do echo $i; sleep 1; done', {
  onStdout: (chunk) => process.stdout.write(chunk),
});

// Files
await sandbox.filesystem.writeFile('/sandbox/home/hello.txt', 'hi');
console.log(await sandbox.filesystem.readFile('/sandbox/home/hello.txt'));

await sandbox.destroy();
```

## Configuration

```typescript
interface SandboxCliConfig {
  /** API endpoint; falls back to SANDBOX_ENDPOINT */
  endpoint?: string;
  /** Bearer token; falls back to SANDBOX_TOKEN */
  token?: string;
  /** On a gateway, the organization to act in; falls back to SANDBOX_ORG */
  org?: string;
  /** Default sandbox lifetime in milliseconds; unset leaves the server's default */
  timeout?: number;
}
```

### Create options

| ComputeSDK option | sandbox-cli field |
|---|---|
| `image` / `templateId` | `image` (an OCI image) |
| `snapshotId` | `snapshot_id` |
| `name` | `name` |
| `envs` | `env` |
| `metadata` | `labels` (values as strings) |
| `cpus` / `vcpus` / `cpu` | `cpus` |
| `memoryMb` / `memory` / `memoryMiB` / `memMiB` | `memory_mb` |
| `diskMb` / `diskMiB` | `disk_mb` |
| `timeout` (ms) | `lifetime_secs` |

The server's policy has the last word: a request may tighten what is in force,
never loosen it, and one it cannot honour is refused rather than weakened.

## Supported

- Sandbox lifecycle: `create`, `getById`, `list`, `destroy`
- `runCommand`, with `cwd`, `env`, `timeout` and `background`; a command that
  outruns its `timeout` is killed and reported with exit code 124. A command
  with no `timeout`, or one over 4 minutes, runs as a background shell job read
  in short requests, since Node's fetch gives up on a request after 300 s
- Lifetime: unbounded (`lifetime: { unbounded: true }`). A sandbox created
  without `timeout` has no lifetime unless the server sets
  `limits.max_lifetime_secs` (none by default). `extendLifetime(ms)` sets
  `lifetime_secs` to the sandbox's age plus `ms`. A sandbox with no process
  running and no request using it is ended after the server's idle timeout
  (1800 s by default)
- `pause` / `resume` (`POST …/suspend`, `…/resume`), keeping memory and
  processes, on servers with the `suspend` capability (others answer 501)
- Live output (`onStdout` / `onStderr`) through the API's own process stream
- Filesystem: `readFile`, `writeFile`, `mkdir`, `readdir`, `exists`, `remove`
- `getInfo`

## Limitations

- `getUrl` is not supported. A port inside a sandbox is reached through the
  API's tunnel (an upgraded connection to the guest's own loopback), not a
  public URL; use `sandbox-cli tunnel`.
- Commands run through `sh -c` as the sandbox user, starting in
  `/sandbox/home`.

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
