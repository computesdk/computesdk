# @computesdk/canter

Run commands in Linux virtual machines in a [Canter](https://canter.dev) workspace. The direct provider uses your Canter credentials and defaults to a free sandbox with one vCPU and 1 GiB of memory.

## Installation and credentials

```sh
npm install computesdk @computesdk/canter
```

1. Create a personal API key in [Canter account settings](https://canter.dev/app/account/api-keys). Store it as `CANTER_API_KEY` in the calling environment.
2. Choose a workspace you can write to. Set `CANTER_WORKSPACE_ID` to its `wrk_…` ID. To find the IDs, call `GET https://canter.dev/v1/me` with your key as a bearer token and read `workspaces[].id`.

The key carries its owner's permissions. The adapter sends requests to the selected workspace. Keep the key out of sandbox commands, guest environment variables and labels.

## Run a command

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

| Option | Behavior |
| --- | --- |
| `apiKey` | Canter bearer key. Defaults to `CANTER_API_KEY`. |
| `workspaceId` | A Canter workspace ID such as `wrk_…`. Defaults to `CANTER_WORKSPACE_ID`. |
| `readyTimeoutMs` | Provisioning deadline in milliseconds, default 120,000. A failed or aborted boot triggers cleanup. |
| `size` | Defaults to `free-1x1`. Paid options are `s-1x2`, `s-2x4`, `s-2x8` and `s-4x16`. They require billing and an enabled sandbox product. |

Free creation can activate Sandboxes in the owner's personal workspace. Canter applies the account's normal usage limits and idle sleep policy. Standard size requests must match the configured shape exactly. The adapter never automatically upgrades a free size to a paid one. Creating an instance accepts a name, string labels in `metadata`, default guest environment variables in `envs`, and an abort signal. Fixed lifetimes, arbitrary images, snapshots and public port URLs are unsupported.

## Behavior

- `create()` waits for readiness. `list()` and `getById()` can also return starting instances. Commands sent to those instances queue through Canter. The `sandbox` alias uses the same instance manager.
- `runCommand` supports `cwd`, `env`, separate stdout and stderr callbacks, and a timeout of up to 86,400,000 ms. It defaults to one hour. The recorded streams are read by byte offset. A nonzero command exit is returned to the caller. Transport errors, invalid responses and truncated logs throw. A timeout returns exit code 124.
- With `background: true` the result acknowledges launch. Use `startProcess` for interactive process control. The SDK supplies its shell filesystem and process implementations. Use `/workspace` for working files and `/tmp` for scratch data.
- `destroy()` returns once Canter acknowledges the deletion request or reports the sandbox missing. The sandbox immediately disappears from `list()` and `getById()`, including for new clients. Canter finishes and verifies VM removal in the background, even if the client exits. The sandbox can still count against quota until cleanup finishes.

## Development

From a built ComputeSDK checkout, run `pnpm --filter @computesdk/canter test:unit`. The following tests require opt-in, real credentials and a dedicated empty workspace. Each command provisions one free sandbox and consumes account quota.

```sh
CANTER_LIVE_TEST=1 pnpm --filter @computesdk/canter test:integration
CANTER_LIVE_TEST=1 pnpm --filter @computesdk/canter test:conformance
```

The lifecycle test exercises the package entry point, a command during provisioning when observed, file I/O, a failed command, timeout and removal from the SDK. Physical cleanup continues on Canter after the test exits. The second command runs ComputeSDK’s shared suite against one VM. Check the workspace for cleanup if a test is interrupted.
