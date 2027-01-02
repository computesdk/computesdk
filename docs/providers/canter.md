---
description: >-
  Run Linux commands in a Canter workspace, stream results and work with files
  through the direct ComputeSDK provider.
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

# Canter

[Canter](https://canter.dev) runs each sandbox in a Linux VM. Use this adapter with a personal Canter key and a workspace ID.

## Installation and setup

```sh
npm install computesdk @computesdk/canter
```

1. Create a personal API key in [Canter account settings](https://canter.dev/app/account/api-keys). Store it as `CANTER_API_KEY` in the calling environment.
2. Choose a workspace you can write to. Set `CANTER_WORKSPACE_ID` to its `wrk_…` ID. To find the IDs, call `GET https://canter.dev/v1/me` with your key as a bearer token and read `workspaces[].id`.

The key carries its owner's permissions. The adapter sends requests to the selected workspace. Keep the key out of sandbox commands, guest environment variables and labels.

## Run your first command

The default size, `free-1x1`, provides one vCPU and 1 GiB of memory. Creating a free sandbox can enable Sandboxes in your personal workspace and uses your free allowance.

```typescript
import { compute } from 'computesdk';
import { canter } from '@computesdk/canter';

const client = compute({ provider: canter() });
const sandbox = await client.instances.create({ name: 'first-run' });
try {
  const result = await sandbox.runCommand('node -v', { timeout: 30_000 });
  console.log(result.stdout, result.stderr, result.exitCode);
} finally {
  await sandbox.destroy();
}
```

## Configuration

Pass these options to `canter()`.

| Option | How it works |
| --- | --- |
| `apiKey` | Defaults to `CANTER_API_KEY`. |
| `workspaceId` | Defaults to `CANTER_WORKSPACE_ID`. All sandbox operations use this workspace. |
| `readyTimeoutMs` | Defaults to 120,000 ms. If startup times out, the adapter requests deletion. |
| `size` | Defaults to `free-1x1`. Paid shapes `s-1x2`, `s-2x4`, `s-2x8` and `s-4x16` require explicit selection and billing. |

A [standard size](../reference/sizes.md) must match the configured CPU and memory. Requesting a larger size class never upgrades the default free sandbox.

## Sandbox lifecycle

- `create()` waits until the VM can accept commands. During startup, another client can find the instance with `list()` or `getById()` and queue commands. Allow time for startup in the command timeout when using this path.
- Use `/workspace` for files and `/tmp` for temporary data. Commands support environment variables, separate stdout and stderr callbacks, background execution and interactive processes. The SDK provides file operations through shell commands.
- `destroy()` returns when Canter accepts deletion or the sandbox is already absent. New lookups return `null` and lists exclude it. Canter continues cleanup if your process exits. The sandbox can still occupy a quota slot until the VM is gone.
- Public port URLs, custom images, templates, snapshots and fixed sandbox lifetimes are unavailable through this adapter.
