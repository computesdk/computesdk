# @computesdk/runtime

[Runtime Cloud](https://withruntime.com) provider for ComputeSDK. Each sandbox is a
Firecracker microVM with its own Linux kernel and disk, driven through
Runtime's TypeScript SDK, [`withruntime`](https://www.npmjs.com/package/withruntime).

```bash
pnpm add computesdk @computesdk/runtime
```

Requires Node.js 22.12 or later.

```ts
import { compute } from 'computesdk'
import { runtime } from '@computesdk/runtime'

compute.setConfig({
  provider: runtime({ apiKey: process.env.RUNTIME_API_KEY }),
})

const sandbox = await compute.instances.create()
const result = await sandbox.runCommand('node --version')
console.log(result.stdout)
await sandbox.destroy()
```

Get a key at <https://withruntime.com/account/keys>, or run
`npx withruntime login` once on a machine and the provider uses the key it
saves.

## Configuration

| Option              | Environment variable | Description                                                                                         |
| ------------------- | -------------------- | --------------------------------------------------------------------------------------------------- |
| `apiKey`            | `RUNTIME_API_KEY`    | Runtime API key.                                                                                    |
| `baseUrl`           | `RUNTIME_API_URL`    | API origin. Defaults to `https://api.withruntime.com`.                                              |
| `create`            | —                    | Defaults for every create: `image`, `vcpu`, `memoryGB`, `diskGB`, `network`, `deleteAfterSeconds`. |
| `previewVisibility` | —                    | `private` (default) or `public`, for `getUrl`.                                                      |
| `previewTtlSeconds` | —                    | How long a private preview's token lasts, 60 s to 7 days. Defaults to one day.                      |

`create` takes `templateId` (a Runtime image), `snapshotId`, `name`,
`metadata` (stored as labels), `timeout`, `vcpus`, `memoryMiB`, `diskMiB` and
`envs`, plus `cpu: 'max'` for Runtime's fastest vCPUs (AMD Zen 5, 4 GB of
memory per vCPU). Per call, it forwards as Runtime's only `cpu`, `memoryGB`,
`diskGB`, `idlePauseSeconds`, `autoWake`, `restoreHistoryDays`,
`deleteProtection`, `maxCost`, `doors`, `copies`, `makePassword` and
`getOrCreate`; Runtime's other fields (`user`, `network`, `env`, `secrets`,
`run`, `start`, `files`, `labels`, ...) go under the config's `create`, since
other providers read those names in their own shapes. `envs` become the
sandbox's own environment, kept by every handle to it, when they fit Runtime's
create cap (32 vars and 32768 bytes of names and values, with any configured
`create.env`); past it, they are sent with every command instead. `memoryMiB` and `diskMiB` are converted to Runtime's GB
(10^9 bytes), so 16384 MiB is 17.18 GB, never less than asked. `volumes:
[{ volume, mountPath }]` mounts one volume at create, and `compute.volume`
creates, finds, lists and deletes volumes. `timeout` is the sandbox's lifetime: Runtime deletes it then, 30 minutes
when none is given (`create: { deleteAfterSeconds: 0 }` keeps it until
destroyed). `sandbox.extendLifetime(ms)` moves the current end `ms` later
(whole seconds, renewable without a total cap); it does nothing for a sandbox
kept until destroyed. A `timeout` or extension past ten years is sent as no
lifetime (kept until destroyed), so the provider declares
`lifetime: { unbounded: true, defaultMs: 1800000 }`. An idle sandbox (60 s by
default, `create: { idlePauseSeconds }`) is paused with its memory kept and
resumed by the next call. `sandbox.pause()` and `sandbox.resume()` pause and
resume it with memory and processes kept. `sandbox.destroy()` deletes the sandbox, its memory and its disk.
`sandbox.getInstance()` returns the `withruntime` sandbox for anything
else Runtime offers: processes, terminals, previews, network rules, desktop
and more.

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
