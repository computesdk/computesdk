# @computesdk/tuist

[Tuist](https://tuist.dev) sandboxes for ComputeSDK: Linux Firecracker microVMs that boot in about a second, and macOS VMs on Apple silicon with Xcode.

## Installation

```bash
npm install computesdk @computesdk/tuist
```

## Credentials

The adapter uses an account token with the `account:sandboxes:write` scope. Create one with the Tuist CLI:

```bash
tuist account tokens create <account-handle> --scopes account:sandboxes:write --name computesdk
```

```bash
TUIST_TOKEN=tuist_...
TUIST_ACCOUNT_HANDLE=your-account
# Optional: another Tuist server, such as a self-hosted one
TUIST_URL=https://tuist.dev
```

## Usage

```typescript
import { tuist } from '@computesdk/tuist';

const provider = tuist({
  token: process.env.TUIST_TOKEN,
  accountHandle: process.env.TUIST_ACCOUNT_HANDLE,
});

const sandbox = await provider.instances.create({ sizeClass: 'md' });
const result = await sandbox.runCommand('node --version');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Tuist');
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

await sandbox.destroy();
```

### macOS with Xcode

```typescript
const mac = await provider.instances.create({
  platform: 'darwin',
  xcodeVersion: '26.1.1',
});
const build = await mac.runCommand('xcodebuild -version');
await mac.destroy();
```

## Configuration

```typescript
interface TuistConfig {
  /** Account token with account:sandboxes:write. Defaults to TUIST_TOKEN. */
  token?: string;
  /** Account that owns the sandboxes. Defaults to TUIST_ACCOUNT_HANDLE. */
  accountHandle?: string;
  /** Tuist server. Defaults to TUIST_URL, then https://tuist.dev. */
  baseUrl?: string;
  /** Platform of new sandboxes when create options don't pick one. Defaults to 'linux'. */
  platform?: 'linux' | 'darwin';
  /** Wait up to ~25 s in the server for a host or a limit to free up. Defaults to false: fail at once so ComputeSDK falls back. */
  waitForCapacity?: boolean;
}
```

Create options beyond the standard ones:

| Option | Platform | Meaning |
| --- | --- | --- |
| `platform` | both | `linux` or `darwin`. `xcodeVersion`, `osVersion` or `repository` imply `darwin`. |
| `templateId` | both | A Tuist sandbox template name. |
| `xcodeVersion` | macOS | Exact Xcode version, such as `26.1.1`. |
| `osVersion` | macOS | macOS release, such as `macos-27`. |
| `repository` | macOS | A connected repository (`owner/name`); the sandbox boots from its prebuild with the default branch checked out. |
| `vcpus`, `memoryMb` | both | Native shape. Linux: 2/4096, 4/8192, 8/16384. macOS: 8 vCPU with 8192, 16384 or 24576. |
| `guaranteedVcpus` | Linux | vCPUs the sandbox is guaranteed: 1, 2, 4 or 8. |
| `workspaceGb` | both | Workspace disk size, 1 to 100. |
| `timeout` | both | Lifetime in ms, from 5 minutes to 24 hours (default 2 hours). When it ends the sandbox is paused and archived, keeping its files. |
| `envs` | both | Environment variables applied to every command run through this instance. |

## Standard sizes

| `sizeClass` | Linux | macOS |
| --- | --- | --- |
| `md` | 2 vCPU guaranteed, 4 GiB | unsupported |
| `lg` | 4 vCPU guaranteed, 8 GiB | unsupported |
| `xl` | 8 vCPU guaranteed, 16 GiB | 8 vCPU, 16 GiB |
| `xs`, `sm`, `2xl`, `3xl` | unsupported | unsupported |

Every Linux sandbox boots with 16 vCPUs and bursts into idle cores past its guarantee; `sizeClass` reserves the class's vCPUs as the guarantee.

## Features

- Commands run with `bash -l`. Plain commands use Tuist's `exec`; streaming (`onStdout`/`onStderr`), background commands and timeouts over 10 minutes use Tuist's detached commands API, which streams output natively and runs up to 6 hours.
- Filesystem: reads and large writes use Tuist's file API; small writes and directory operations run as shell commands.
- `pause()` / `resume()` keep memory and running processes.
- `extendLifetime(ms)` restarts the lifetime from now.
- `list()` pages through every sandbox of the account.
- `getUrl({ port })` exposes the port over HTTPS and returns a URL that carries the port's access token, so programs open it without signing in. Treat it as a secret. `getUrl({ port, public: true })` makes a link anyone can open, and `newToken: true` revokes the old token and returns a URL with a new one.
- `name` names the sandbox, unique per account until it is deleted; a taken name fails with a `name_taken` error that says it already exists. Names start with a letter or digit and use letters, digits, `.`, `_` and `-`, up to 128 characters.
- String values of `metadata` become Tuist labels (up to 32); other values are dropped. Names and labels can't be changed after create.

## Snapshots

```typescript
const snapshot = await provider.snapshot.create(sandbox.instanceId, { name: 'deps-installed' });
await provider.snapshot.waitUntilReady(snapshot.id);
const copy = await provider.instances.create({ snapshotId: snapshot.id });
```

A snapshot holds the sandbox's disks, not its memory, so processes start fresh in a sandbox created from it. Saving pauses a running sandbox, copies its disks and resumes it. A snapshot is `saving` until it can be restored; `waitUntilReady` polls until it is `ready`. One snapshot can seed any number of sandboxes. A sandbox created from a snapshot takes its platform, template and disk from it, so `platform`, `templateId`, `xcodeVersion`, `osVersion`, `repository` and `workspaceGb` are refused next to `snapshotId`. Snapshots expire after 7 days, and an account keeps at most 20.

## Limitations

- `exec` caps stdout and stderr at 1 MiB each. Use streaming for commands with more output.
- Snapshots keep disks only, and there is no in-place restore: create a new sandbox from the snapshot.
