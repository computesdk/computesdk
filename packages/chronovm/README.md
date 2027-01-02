# @computesdk/chronovm

ChronoVM sandbox provider adapter for [ComputeSDK](https://computesdk.com).

ChronoVM runs hardware-isolated **Linux 6.12.20 KVM microVMs** with content-addressed Merkle RAM + ChronoFS disk trees, supporting:

- **~2 ms live microVM forks** (`1–8 vCPU`, `256 MiB – 16 GiB RAM`, `40 GiB` sparse rootfs)
- **Full-state Merkle snapshots & fanout** (`snapshot.create`, `snapshot.list`, `snapshot.delete`, instant fork restore)
- **Memory-preserving pause/resume** (`sandbox.pause`, `sandbox.resume`)
- **Native streaming binary File API** (`PUT/GET/DELETE /edge/v1/sandboxes/:id/files` up to `200 MiB`, zero base64 overhead)
- **Persistent ext4 volumes** (`volume.create`, `volume.get`, `volume.list`, `volume.delete`, mount-at-create)
- **Direct OCI image boot** (`ubuntu:24.04` etc. via zero-ext4 ChronoFS CAS + warm Merkle checkpoint cache)
- **Full Docker-in-KVM (`5/5` CI capabilities) & CRIU live process checkpoint/restore**

## Installation

```bash
npm install @computesdk/chronovm computesdk
```

## Usage

```ts
import { compute } from 'computesdk'
import { chronovm } from '@computesdk/chronovm'

compute.setConfig({
  provider: chronovm({
    apiKey: process.env.CHRONOVM_API_KEY,
  }),
})

const sandbox = await compute.sandbox.create()
const result = await sandbox.runCommand('node -v')
console.log(result.stdout)
await sandbox.destroy()
```

## Environment Variables

- `CHRONOVM_API_KEY` — ChronoVM API key (create at https://chronovm.com)
- `CHRONOVM_BASE_URL` — Optional override (defaults to `https://chronovm.com`)
