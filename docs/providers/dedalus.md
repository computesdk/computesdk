# Dedalus Machines

Install `computesdk` and `@computesdk/dedalus` in a Node.js application.
Set `DEDALUS_API_KEY` on the server using a key from your [Dedalus account](https://www.dedaluslabs.ai/dashboard).
This adapter calls the [Machines API](https://docs.dedaluslabs.ai/dcs/dm/dedalus-machines)
directly. Hosted Sandbox Router availability is managed separately.

## Route a task to Dedalus

```typescript
import { compute } from 'computesdk'
import { dedalus } from '@computesdk/dedalus'

compute.setConfig({ providers: [dedalus({ autosleep: '5m' })] })
const vm = await compute.instances.create({ provider: 'dedalus', sizeClass: 'sm' })
try {
  await vm.filesystem.writeFile('/root/task.txt', 'ready')
  await vm.pause!()
  await vm.resume!()
  console.log(await vm.filesystem.readFile('/root/task.txt'))
} finally {
  await vm.destroy()
}
```

For a trial, add `dedalus()` to your existing direct providers and pin selected
creates with `provider: 'dedalus'`. Pinned requests forward errors to the caller.
For priority fallback, use an unpinned create without a standard size, and set
`providerStrategy: 'priority'` and `fallbackOnError: true`. Check `vm.provider`
before recording timing and cost. Existing VMs stay on their original provider.

## Behavior

- The default is 1 vCPU, 1 GiB RAM and 10 GiB persistent storage. Use `sizeClass`
  or `vcpus` and `memoryMiB`. Account quotas apply. Use `storageGiB` on the provider.
- `runCommand` uses Bash as root in `/root`. The default command timeout is
  300,000 ms. Use `cwd`, `env` and `timeout` per command. ComputeSDK provides
  shell-based file operations. Truncated command output raises an error.
- Sleep stops processes. Keep work on the root disk outside temporary mounts.
  Storage charges can continue during sleep. Destroy completed machines.
- `getUrl({ port: 3000 })` requests an organization-private HTTPS link.
  Set `public: true` only for a service intended for anyone with the link.
  The adapter never changes an existing port's visibility.
- A ready custom image ID can be supplied as `templateId`. Snapshot restore,
  separate volume mounts and native egress rules are unsupported.
