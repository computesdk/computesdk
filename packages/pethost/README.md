# @computesdk/pethost

Pethost provider for ComputeSDK: [Pethost Agent Sandboxes](https://pethost.dev/sandboxes/), Firecracker microVMs for AI agents, each with its own Linux kernel. Commands and files go through Pethost's API, a paused sandbox keeps its memory and processes, and a sandbox's disk saves as a template that new sandboxes start from.

The default template, `base`, is Ubuntu 24.04 with Python, Node.js, Docker, Claude Code, Codex, OpenCode and a desktop with Chrome. Commands run as `user` in `/home/user`, who has passwordless sudo, or as `root` with `user: 'root'`.

## Installation

```bash
npm install computesdk @computesdk/pethost
```

## Setup

In your workspace of sandboxes at [console.pethost.dev](https://console.pethost.dev), press **Connect an agent**, open **TypeScript** and press **Create an API token**. Then:

```bash
export PETHOST_TOKEN=your_pethost_api_token
# Only when your account has several workspaces of sandboxes:
export PETHOST_WORKSPACE=my-workspace
```

## Usage

```typescript
import { pethost } from '@computesdk/pethost';

const compute = pethost({ size: 'SMALL' });
const sandbox = await compute.instances.create();

try {
  const result = await sandbox.runCommand('python3 -c "print(6 * 7)"');
  console.log(result.stdout); // 42

  await sandbox.filesystem.writeFile('/home/user/app/hello.txt', 'Hello from Pethost');
  console.log(await sandbox.filesystem.readFile('/home/user/app/hello.txt'));
} finally {
  await sandbox.destroy();
}
```

## Configuration

| Option | Meaning |
| --- | --- |
| `token` | API token; falls back to `PETHOST_TOKEN` |
| `workspace` | Workspace id or name, needed when the account has several; falls back to `PETHOST_WORKSPACE` |
| `baseUrl` | API address; falls back to `PETHOST_URL`, then `https://console.pethost.dev` |
| `template` | Template new sandboxes start from; default `base` |
| `size` | `SMALL` (2 vCPU, 4 GiB), `DEFAULT` (4, 8), `LARGE` (8, 16) or `XLARGE` (16, 32); default: the template's, `DEFAULT` for `base` |
| `timeout` | Lifetime in milliseconds: deletes a sandbox this long after its create, however busy it is (`lifecycle.deleteAfterSeconds`, rounded up to a second) |
| `idleTimeout` | Deletes a sandbox once it has been idle this many milliseconds (`lifecycle.deleteAfterIdleSeconds`); a busy one lives on |
| `deleteAfterSeconds` | The lifetime in seconds, the native form of `timeout` (which wins when both are set); `0` is never |
| `user` | Who commands run as: `user` (the default) or `root`; a command's own `user` option overrides it |
| `settings` | Native settings for every create: `lifecycle`, `egress`, `ingress`, `environment` |

`create()` takes `templateId`, `snapshotId`, `sizeClass` or native `size`, `name`, `envs` (added to the variables of `settings.environment`, workspace secrets among them), `metadata` (stored as labels), `timeout`, `idleTimeout`, `deleteAfterSeconds` and native `settings`. It refuses other providers' CPU and memory fields and `image`, rather than ignore them.

## Features

| Capability | Notes |
| --- | --- |
| `runCommand` | `bash -lc`, with `cwd`, `env`, `timeout` (exit code 124 when it ends a command), `background` and `user` (`PethostRunCommandOptions`) |
| Live output | `onStdout`/`onStderr` from Pethost's command stream |
| Processes | `startProcess` through ComputeSDK's shell process runtime |
| Filesystem | Pethost's file API; files over 1 MiB are read, and over 8 MiB written, through links to the sandbox's server that expire after an hour |
| `getUrl` | A private port's address (requests send `Pethost-Token`; `getPethostPortLink` returns the token), or a public one with `public: true` |
| `list`, `getById` | Every sandbox of the workspace that is not deleted |
| Pause and resume | Memory and processes kept |
| Snapshots and templates | Pethost templates: the disk and settings, saved while the sandbox runs on; many sandboxes start from one |
| `sizeClass` | `md`, `lg`, `xl`, `2xl` map to `SMALL`, `DEFAULT`, `LARGE`, `XLARGE`; your plan names the largest |

Use `sandbox.getInstance().client`, the [`pethost`](https://www.npmjs.com/package/pethost) SDK's client, for what ComputeSDK does not cover: the desktop, coding agents, secrets and the egress allow-list.

## Notes

- A sandbox idle for 5 minutes pauses, and after 30 minutes it stops, keeping its disk. Any command, file call or request to a port wakes a paused one; `getById` wakes one too, since the factory reads its egress pointer through the file API. Change the timers in `settings.lifecycle`.
- Lifetime: unbounded (`lifetime: { unbounded: true }`). A sandbox has no default lifetime or cap; it lives until deleted, by its `idleTimeout`, or at the end of its `timeout` / `deleteAfterSeconds` (from create, the config or its template). Idle sandboxes pause after 5 minutes (memory kept; any call resumes them) and stop after 30 minutes (processes end) unless `settings.lifecycle` sets `pauseAfterIdleSeconds` / `stopAfterIdleSeconds` to `0`. `extendLifetime(ms)` sets `deleteAfterSeconds` to the sandbox's age plus `ms`, rounded up to a second, and does nothing for a sandbox without one.
- A foreground command that runs past 10 seconds is followed through the command stream. Pethost keeps the newest 64 KiB of a command's output for a late reader, so pass `onStdout`/`onStderr` when a command writes more than that in its first seconds.
- Templates keep files and settings, not memory; a new version is ready to start from after `snapshot.waitUntilReady(id)`. The settings include the source's `deleteAfterSeconds`, which a sandbox started from the template counts from its own create. Sending `timeout`, `idleTimeout` or `deleteAfterSeconds` sends the whole `lifecycle` settings group, so the template's other lifecycle timers (including its `deleteAfterSeconds`) revert to Pethost's defaults unless passed in `settings.lifecycle`; pass `deleteAfterSeconds: 0` to drop a template's lifetime.
- `user` applies to commands, and to processes started through them; file calls go through Pethost's file API whoever runs the commands.
- `template.delete(id)` deletes every version of the id's name: Pethost deletes a name whole. `snapshot.delete(id)` deletes a snapshot whose version is its name's only one, as every name `snapshot.create` gives is, and refuses one that has other versions.
- Sandboxes run in one region, in the EU. `regionClass` names US areas, so with `regionMode: 'only'` a create fails before it starts, and without it the sandbox runs in the EU.

## Billing

Sandboxes are billed by the second at your workspace's plan; a paused one at a lower rate, and a stopped one by the disk it keeps. Delete a sandbox when you are done (`destroy()`), pass `idleTimeout` to delete it once idle, or `timeout` to delete it that long after its create. Docs: [pethost.dev/docs/sandboxes](https://pethost.dev/docs/sandboxes/).
