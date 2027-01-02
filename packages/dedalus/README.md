# @computesdk/dedalus

Run commands on persistent Linux VMs with Dedalus Machines in ComputeSDK direct mode.
Get an API key from the [Dedalus dashboard](https://www.dedaluslabs.ai/dashboard)
and set `DEDALUS_API_KEY` in the calling process. The organization needs compute credit.

```sh
npm install computesdk @computesdk/dedalus
```

```typescript
import { compute } from 'computesdk'
import { dedalus } from '@computesdk/dedalus'

compute.setConfig({ providers: [dedalus()] })
const vm = await compute.instances.create({ provider: 'dedalus', sizeClass: 'xs' })
try {
  const result = await vm.runCommand('uname -s && whoami')
  console.log(result.stdout)
} finally {
  await vm.destroy()
}
```

The default machine has 1 vCPU, 1024 MiB RAM, 10 GiB storage and a five-minute
idle window. Set `storageGiB`, `autosleep` or `apiKey` in `dedalus({ ... })`.
Pass a standard `sizeClass` or set `vcpus` and `memoryMiB` at creation.
Use `templateId` for a ready Dedalus image ID.

Commands run as root. Keep control-plane credentials on the caller. Values passed
through `envs` are sent with commands on the original handle and are readable by
guest code. Pass them again as command `env` after reattaching.

`pause()` sleeps the VM and stops compute billing. Persistent storage remains
billable. `resume()` restores the root disk, excluding temporary mounts such as
`/tmp`. Restart processes after waking. Port URLs are private by default.

## Contributor checks

From the workspace root, after building, run `pnpm --filter @computesdk/dedalus test`.
For a billed check using one disposable VM, set `DEDALUS_API_KEY` and run
`node packages/dedalus/smoke.mjs`. The script requests a private port and
destroys the machine in a finally block. Setting `RUN_INTEGRATION=1` with the
key enables the larger live conformance suite, which creates multiple machines.
