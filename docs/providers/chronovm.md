# ChronoVM

[ChronoVM](https://chronovm.com) provides hardware-isolated Linux 6.12 KVM microVMs with content-addressed Merkle RAM and ChronoFS disk trees, optimized for parallel AI agent swarms.

## Setup

```bash
npm install @computesdk/chronovm computesdk
```

Set your API key (create one at [chronovm.com/studio](https://chronovm.com/studio) via GitHub OAuth or email):

```bash
export CHRONOVM_API_KEY="cvm_live_..."
```

## Quick Start

```ts
import { compute } from 'computesdk'
import { chronovm } from '@computesdk/chronovm'

compute.setConfig({
  provider: chronovm({
    apiKey: process.env.CHRONOVM_API_KEY,
  }),
})

const sandbox = await compute.sandbox.create()
const { stdout } = await sandbox.runCommand('node -v')
console.log(stdout)
await sandbox.destroy()
```

## Capabilities

| Feature | Support | Notes |
|---|---|---|
| **Sizes** | `1–8 vCPU`, `256 MiB – 16 GiB RAM`, `40 GiB` disk | Automatically routes `1 vCPU → base`, `2–5 → smp-4vcpu`, `6–8 → smp-8vcpu` |
| **Snapshots** | Full memory + rootfs (`fork: true`, `readiness: 'immediate'`) | `snapshot.create`, `snapshot.list`, `snapshot.delete` |
| **Pause / Resume** | Full memory preserved (`$0/hr` idle) | `sandbox.pause()`, `sandbox.resume()` |
| **Filesystem API** | Native streaming binary HTTP/2 (up to `200 MiB`) | Zero base64 overhead on `/workspace` and relative paths |
| **Volumes** | Persistent ext4 volumes | `volume.create/get/list/delete` + mount at create |
| **OCI Images** | Direct `image` option (`ubuntu:24.04`, etc.) | Zero-ext4 ChronoFS CAS + warm Merkle checkpoint cache |
| **Lifetime** | Unbounded | No forced TTL |
| **Command timeout** | Up to `600 s` (default `120 s`) | Configurable per `runCommand` call |
