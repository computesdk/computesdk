# TypeScript SDK reference

```typescript
import { compute } from 'computesdk';

const sandbox = await compute.instances.create({ size: 'small' });
try {
  console.log((await sandbox.runCommand('echo hello')).stdout);
} finally {
  await sandbox.destroy();
}
```

Install `computesdk`. The exported `compute` singleton uses the ComputeSDK router by default; no factory call or adapter package is needed. Set `COMPUTE_API_KEY` to authenticate.

## Methods

| Export or method | Purpose |
| --- | --- |
| `compute.instances.create(options)` | Create a sandbox |
| `compute.instances.plan(options)` | Dry-run a create: where it would place and what it would cost, creating nothing |
| `compute.instances.createMany(options)` | Create `count` instances together and return once they are all ready (a sandbox group) |
| `compute.instances.getById(id)` | Reconnect to an existing sandbox |
| `compute.instances.list()` | List running sandboxes |
| `compute.instances.destroy(id)` | Destroy a sandbox |
| `sandbox.runCommand(command, options?)` | Buffered, streaming or background execution |
| `sandbox.filesystem` | File and directory operations |
| `sandbox.getUrl({ port })` | Get a port URL |
| `sandbox.destroy()` | Release the sandbox |

## Create options

Pass options directly to `compute.instances.create()`. With no routing override,
creation follows your organization's saved router.

| Option | Meaning |
| --- | --- |
| `size` | `small`, `medium`, `large`, `xlarge`, `2xlarge` or `3xlarge`; available shapes depend on the provider |
| `cpus`, `memoryMb`, `diskMb` | Raw resource requirements; use these instead of `size` |
| `timeout` | Sandbox lifetime in milliseconds, subject to provider limits |
| `label` | A label for the sandbox, up to 200 characters; falls back to `name` |
| `envs` | Default environment variables for commands |
| `image` / `templateId` | Provider-specific boot image or template |
| `snapshotId` | Restore a provider-supported snapshot |
| `ports` | Up to 3 ports to expose at create, e.g. `[3000]`. Modal, Vercel and Buddy only open ports at create, so declare any port you'll pass to `getUrl`; other providers ignore it |
| `secrets` | Up to 100 organization vault secret names to inject into commands |
| `disk` | Attach a supported disk with `{ diskId, path, readonly?, branch? }` |
| `idempotencyKey` | A stable key for safe creation across process restarts, up to 200 characters |
| `providerOrder` | Explicit placement order; named providers use connected provider keys. See [provider selection](README.md#choose-a-provider) |

```typescript
import { compute } from 'computesdk';

const sandbox = await compute.instances.create({
  size: 'small',
  timeout: 600000,
  label: 'test-run',
  envs: { NODE_ENV: 'test' },
});
try {
  console.log(await sandbox.getInfo());
} finally {
  await sandbox.destroy();
}
```

Use either `size` or raw resources. Compatibility spellings include
`vcpus`, `memoryMiB`, `memMiB`, `memory`, and `diskMiB`. Accepted option names do
not imply that every provider offers the same resources, snapshots or images.
Provider-specific direct-adapter `sizeClass` values are separate from router sizes.

## Create a batch together

`compute.instances.createMany(options)` creates `count` instances and returns
once all of them are ready, so a batch can start working at the same moment
instead of as each box comes up. It takes `create()`'s options plus the
group's own, and places every instance the way `create()` would. Groups go
through the ComputeSDK platform router; another provider throws.

```typescript
import { compute, InstanceGroupError } from 'computesdk';

const group = await compute.instances.createMany({
  count: 256,
  spares: 12,              // start extras; the first 256 ready are kept, the rest destroyed
  readyTimeoutMs: 30_000,  // how long one instance may take to be ready
  deadlineMs: 120_000,     // replace slow and failed creates until then
  size: 'small',
});
await Promise.all(group.instances.map((box) => box.runCommand('./job.sh')));
await group.release();     // destroy every instance the group started
```

| Field | Meaning |
| --- | --- |
| `state` | `ready` (all `count` are ready) or `partial` (the deadline passed with fewer; `instances` holds the ready ones) |
| `instances` | The ready instances, ordinary handles you can use and destroy one by one |
| `counts`, `attempts`, `errors` | How many are ready, failed or released; creates started; why creates failed, most common first |
| `release()` | Stop the group and destroy every instance it started |

Without `deadlineMs`, the group returns what's ready at `readyTimeoutMs`. With
it, an instance not ready by `readyTimeoutMs` gets a replacement started beside
it (the first ready wins). When no instance is ready, `createMany` throws an
`InstanceGroupError` whose `group.failure` and `group.errors` say why.

## Dry-run a create

`compute.instances.plan(options)` takes the same options as `create()` and
sends the create with `dryRun: true`. Every create check runs; nothing is
created and nothing bills. It resolves with a `SandboxPlan`:

```typescript
import { compute, type SandboxPlan } from 'computesdk';

const plan: SandboxPlan = await compute.instances.plan({ size: 'large', timeout: 600000 });
if (!plan.ok) throw new Error(`cannot place: ${plan.reason}`);
console.log(plan.placement?.provider, plan.rate, plan.requiredHoldUsd, plan.creditBalanceUsd);
for (const step of plan.walk) console.log(step.entry, step.verdict, step.reason ?? '');
```

| Field | Meaning |
| --- | --- |
| `ok`, `reason` | Whether the create would place; when not, a typed code such as `insufficient_credits`, `no_provider_configured`, `api_key_spend_limit` or `provider_resources_unavailable` |
| `placement` | `source` (`house` or `own-key`), `provider`, `region`, `size` and the resolved `box` |
| `rate`, `estimatedCostUsd` | Price per unit and estimated cost for the timeout |
| `requiredHoldUsd`, `creditBalanceUsd`, `topUpPath` | Credit hold a managed placement needs, the balance, and where to top up |
| `providerOrder`, `walk` | The router order and each entry's `verdict` (`places`, `fallback` or `skipped`) with its `reason` |
| `cooling`, `pool` | Providers cooling down after failures; warm-pool `eligible` and `banked` count |
| `houseSpread` | Under the `auto` and `cheapest` strategies, each create picks a managed account by weight. `walk` and `placement` show the ranking, and `houseSpread.accounts[].share` is each account's chance of being tried first. Absent when create walks the order shown |
| `replay` | Set when your `idempotencyKey` already names a sandbox: `{ sandboxId, status }` |

A plan that cannot place resolves with `ok: false`; it does not throw. Invalid
options and API errors (400, 402, 409) reject exactly as `create()` does. Only
the ComputeSDK router supports `plan()`; with explicit direct providers it
rejects. `compute.sandbox.plan` is the same method. If the server does not
support dry runs yet and creates a real sandbox instead, `plan()` destroys it and
rejects with a `PlatformClientError` whose code is `dry_run_unsupported`.
## Command options

`runCommand(command, options?)` returns `stdout`, `stderr` and `exitCode`.

| Option | Meaning |
| --- | --- |
| `cwd` | Working directory inside the sandbox |
| `env` | Per-command environment variables |
| `timeout` | Command duration in milliseconds. Hosted commands above 790 seconds use a tracked process automatically. |
| `onStdout`, `onStderr` | Callbacks for streamed output |
| `background` | Start detached work rather than wait for completion |

See [run commands](../guides/commands.md) and [errors and limits](errors.md).

## Files, URLs and lifecycle

- `filesystem.readFile(path)` reads UTF-8 text; `writeFile(path, content)` writes it.
- `filesystem.mkdir(path)` creates a directory; `readdir(path)` lists entries.
- `getUrl({ port, protocol? })` resolves a provider-supported port URL.
- `getInfo()` reads sandbox details; `sandboxId` identifies the sandbox.
- `destroy()` releases the sandbox. Finishing a command or closing the client does not destroy it.

Read the task guides for [files](../guides/files.md), [previews](../guides/previews.md)
and [lifecycle](../guides/lifecycle.md). `sandbox` remains a deprecated alias for
`instances` on the compute object. Actions and organization resources use the
[REST API](../platform/api-reference.md).

## Compatibility

`computesdk@4.1.18` and earlier do not include the default router. Upgrade to a
release containing built-in routing to use the examples in these docs.

Explicit provider and multi-provider configurations continue to work. An
invalid explicit configuration still fails; it does not silently use the router.
See the [GitHub adapter documentation](https://github.com/computesdk/computesdk/blob/main/OPEN_SOURCE.md)
for existing direct provider integrations.
