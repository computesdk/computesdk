---
description: >-
  Pethost provider for ComputeSDK - Firecracker microVM sandboxes, each with its
  own kernel, with native commands and files, port URLs, pause with memory kept
  and templates.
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

# Pethost

[Pethost Agent Sandboxes](https://pethost.dev/sandboxes/) provider for ComputeSDK. Each sandbox is a Firecracker microVM with its own Linux kernel, started from a template. The default template, `base`, is Ubuntu 24.04 with Python, Node.js, Docker, Claude Code, Codex and OpenCode. Commands run as `user` in `/home/user`, who has passwordless sudo, or as `root` with `user: 'root'`.

## Installation & Setup

```bash
npm install @computesdk/pethost
```

In your workspace of sandboxes at [console.pethost.dev](https://console.pethost.dev), press **Connect an agent**, open **TypeScript** and press **Create an API token**. Add it to a `.env` file:

```bash
PETHOST_TOKEN=your_pethost_api_token
```

## Usage

```typescript
import { pethost } from '@computesdk/pethost';

const compute = pethost({
  token: process.env.PETHOST_TOKEN,
  size: 'SMALL',
});

// Create a sandbox from the base template
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Pethost!"');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/home/user/hello.py', 'print("Hello World")');
console.log((await sandbox.runCommand('python3 hello.py')).stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface PethostConfig {
  /** API token - if not provided, will use the PETHOST_TOKEN env var */
  token?: string;
  /** Workspace id or name, when the token's account has several (PETHOST_WORKSPACE) */
  workspace?: string;
  /** API address (PETHOST_URL; default https://console.pethost.dev) */
  baseUrl?: string;
  /** Template new sandboxes start from (default: base) */
  template?: string;
  /** SMALL, DEFAULT, LARGE or XLARGE (default: the template's, DEFAULT for base) */
  size?: 'SMALL' | 'DEFAULT' | 'LARGE' | 'XLARGE';
  /** Delete a sandbox once it has been idle this many milliseconds; a busy one lives on */
  timeout?: number;
  /** Delete a sandbox this many seconds after its create, however busy it is; 0 is never */
  deleteAfterSeconds?: number;
  /** Who commands run as: 'user' (the default) or 'root'; a command's own user option overrides it */
  user?: string;
  /** Native settings for every create: lifecycle, egress, ingress, environment */
  settings?: PethostSettings;
}
```

`create()` also takes `templateId` (a template's name, or `name@version`), `snapshotId`, `size`, `name`, `envs` (added to the variables of `settings.environment`, workspace secrets among them), `metadata` (stored as labels), `timeout`, `deleteAfterSeconds` and native `settings`. It refuses the CPU and memory fields of other providers and `image`.

## Standard sizes

| `sizeClass` | Pethost size | Resolved shape |
| --- | --- | --- |
| `md` | `SMALL` | 2 vCPU / 4096 MiB / 10240 MiB disk |
| `lg` | `DEFAULT` | 4 vCPU / 8192 MiB / 20480 MiB disk |
| `xl` | `LARGE` | 8 vCPU / 16384 MiB / 40960 MiB disk |
| `2xl` | `XLARGE` | 16 vCPU / 32768 MiB / 81920 MiB disk |
| `xs`, `sm`, `3xl` | — | `unsupported` |

`sizeClass` works with `templateId` and `snapshotId`: a saved template runs at its own size or a larger one. Your plan names the largest size it allows.

## Commands and files

- `runCommand` runs `bash -lc` and takes `cwd`, `env`, `timeout` and `background`. A command killed by its timeout reports exit code 124.
- Commands run as the provider's `user`, `user` by default. A command's own `user` option, `'root'` or `'user'`, overrides it (its type is `PethostRunCommandOptions`). File calls go through Pethost's file API whoever runs the commands.
- With `onStdout`/`onStderr`, output comes from Pethost's command stream as it is written. A command that runs past 10 seconds is followed the same way. Pethost keeps the newest 64 KiB of a command's output for a late reader, so stream from the start when a command writes more than that in its first seconds.
- `startProcess` uses ComputeSDK's shell process runtime.
- The filesystem uses Pethost's file API. Files over 1 MiB are read, and files over 8 MiB are written, through download and upload links to the sandbox's server, which expire after an hour.

## Ports

Every port has an HTTPS address, `https://<port>-<sandbox id>.<server>`.

- `getUrl({ port })` returns the address of a private port. It answers only requests with the header `Pethost-Token: <token>`. `getPethostPortLink(sandbox.getInstance(), { port })` returns the address and its token.
- `getUrl({ port, public: true })` makes the port public, so a browser can open it.

## Pause and templates

- `pause()` keeps the sandbox's memory and processes, and `resume()` continues where it was. Any command, file call or request to a port also wakes a paused sandbox, so `getById` wakes one too: the factory reads the egress pointer through the file API. A sandbox idle for 5 minutes pauses by itself, and after 30 minutes it stops, keeping its disk. Change the timers in `settings.lifecycle`.
- Lifetime: a sandbox has no default lifetime or cap; it lives until deleted, by its idle `timeout`, or at the end of its `deleteAfterSeconds` (from create, the config or its template). `extendLifetime(ms)` adds `ms` to `deleteAfterSeconds`, rounded up to a second, so the deadline moves `ms` later; it does nothing for a sandbox without one. `getExpiresAt()` returns the current deadline, read fresh (`null` when there is none).
- `snapshot.create(sandboxId)` and `template.create({ name, sandboxId })` save the sandbox's disk and settings as a template version, `name@version`, while the sandbox runs on. Start new sandboxes from it with `snapshotId` or `templateId`, as many as you need. A new version is saving until it is uploaded, seconds for a small one: call `snapshot.waitUntilReady(id)` before you start from it. It does not keep memory or processes. A template keeps its source's `deleteAfterSeconds`, which a sandbox started from it counts from its own create. Sending `timeout` or `deleteAfterSeconds` sends the whole `lifecycle` settings group, so the template's other lifecycle timers (including its `deleteAfterSeconds`) revert to Pethost's defaults unless passed in `settings.lifecycle`; pass `deleteAfterSeconds: 0` to drop a template's lifetime. `template.delete(id)` deletes every version of the name: Pethost deletes a name whole. `snapshot.delete(id)` deletes a snapshot whose version is its name's only one, as every name `snapshot.create` gives is, and refuses one that has other versions.

## Region

Sandboxes run in one region, in the EU, and keep what they store there. `regionClass` names US areas, so with `regionMode: 'only'` a create fails before it starts, and without it the sandbox runs in the EU.

## Billing

Sandboxes are billed by the second at your workspace's plan. A paused sandbox is billed at a lower rate, and a stopped one by the disk it keeps. Delete a sandbox when you are done (`destroy()`), pass `timeout` to delete it once idle, or `deleteAfterSeconds` to delete it that long after its create, however busy it is.
