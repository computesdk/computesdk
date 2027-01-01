---
description: >-
  MeDo provider for ComputeSDK — fast, open microVM sandboxes proven on
  real-world agent workloads, with dynamic sizing, streaming commands, direct
  filesystem API, memory and disk snapshots, pause/resume, and OCI image boot.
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

# MeDo

[MeDo](https://medo.dev/) provider for ComputeSDK — fast, open, hardware-isolated microVM sandboxes built for real-world AI agent workloads, with zero third-party runtime SDK dependencies, dynamic standard sizing (`xs`–`xl`), streaming commands, direct filesystem access, memory/disk snapshots, pause/resume, and arbitrary OCI image boot.

## Why MeDo

- **Fast** — Sub-second microVM startup, copy-on-write memory and disk snapshots with instant multi-VM fanout restores, and a low-latency direct filesystem and streaming command API.
- **Open & Portable** — Built to avoid runtime and cloud lock-in:
  - **Multiple isolation runtimes**: Supports Firecracker microVMs (default on the hosted endpoint), QEMU/KVM (including Kata Containers), and gVisor / Kubernetes `RuntimeClass` runtimes.
  - **Multi-cloud & self-hosted**: Runs on AWS, GCP, and other clouds or private infrastructure. Point `@computesdk/medo` at any deployment with `MEDO_API_URL` / `MEDO_ENVD_URL`.
  - **Flexible file storage backends**: Infrastructure deployments support S3-compatible object storage (AWS S3, GCS S3-compatible, MinIO, etc.), Kubernetes CSI/PVC and thin-provisioned block volumes, NFS / cloud shared filesystems, and local copy-on-write storage. *(The hosted ComputeSDK endpoint uses ephemeral CoW storage with snapshots; standalone `provider.volume` APIs are not yet exposed.)*
- **Battle-tested on real-world workloads** — Built for and proven in production by [MeDo](https://medo.dev/), running real full-stack application generation, package installs, builds, iterative code edits, and concurrent multi-step agent tool calls—not just synthetic benchmarks.
- **Full-featured ComputeSDK integration** — Zero third-party runtime SDK dependencies (Node 18+ native `fetch`), dynamic `sizeClass` (`xs`–`xl`) without per-size template pre-builds, streaming & concurrent commands, interactive processes, direct filesystem API, memory & disk snapshots, memory-preserving pause/resume, arbitrary public OCI image boot, and per-sandbox `X-Access-Token` authentication enabled by default.

## Installation & Setup

```bash
npm install @computesdk/medo computesdk
```

Visit [medo.dev](https://medo.dev/) (or contact `miaoda@baidu.com`) to obtain an API key, then add it to your `.env` file:

```bash
MEDO_API_KEY=your_medo_api_key
```

By default, `@computesdk/medo` connects to MeDo's public control plane (`https://api.sandbox.dev.medo.dev`) and data plane (`https://sandbox.dev.medo.dev/envd`) in `us-west-2` with per-sandbox `X-Access-Token` enforcement enabled (`secure: true`). Optional `MEDO_API_URL`, `MEDO_ENVD_URL`, `MEDO_DOMAIN`, and `MEDO_REGION` overrides are supported for custom or self-hosted deployments.

## Usage

```typescript
import { medo } from '@computesdk/medo';

const compute = medo({
  apiKey: process.env.MEDO_API_KEY,
});

// Create an XL (8 vCPU / 16 GiB) sandbox
const sandbox = await compute.instances.create({ sizeClass: 'xl' });

// Run a command with live streaming output
const result = await sandbox.runCommand('node -v', {
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(result.stdout);

// Direct filesystem operations
await sandbox.filesystem.writeFile('/workspace/hello.txt', 'Hello from MeDo!');
const content = await sandbox.filesystem.readFile('/workspace/hello.txt');

// Full memory + rootfs snapshot (or pass scope: 'disk' for disk-only FS snapshots)
const snap = await compute.snapshot.create(sandbox.instanceId, { name: 'checkpoint-1' });
const clone = await compute.instances.create({ snapshotId: snap.id });

// Pause / resume with memory and running processes preserved
await sandbox.pause();
await sandbox.resume();

// Clean up
await clone.destroy();
await sandbox.destroy();
await compute.snapshot.delete(snap.id);
```

### Booting an arbitrary OCI image

```typescript
const alpine = await compute.instances.create({
  image: 'alpine:3.20',
  sizeClass: 'sm',
});
const res = await alpine.runCommand('cat /etc/os-release');
await alpine.destroy();
```

## Standard Sizes (`sizeClass`)

MeDo accepts `cpuCount` and `memoryMB` directly on create (including fresh templates, OCI images, and snapshot restores), so standard sizes work without pre-building per-size templates:

| `sizeClass` | `cpuCount` / `memoryMB` | Disk (`resolved.diskMiB`) |
| --- | ---: | ---: |
| `xs` | 1 vCPU / 1024 MiB | 10240 (10 GiB) |
| `sm` | 1 vCPU / 2048 MiB | 10240 (10 GiB) |
| `md` | 2 vCPU / 4096 MiB | 10240 (10 GiB) |
| `lg` | 4 vCPU / 8192 MiB | 10240 (10 GiB) |
| `xl` | 8 vCPU / 16384 MiB | 10240 (10 GiB) |

`2xl` and `3xl` report `unsupported` on the hosted endpoint (8 vCPU / 16 GiB ceiling). Combining `sizeClass` with native `cpuCount` or `memoryMB` throws `InstanceSizeError` with code `conflict`. See [Sandbox sizes](../reference/sizes.md).

## Capabilities and Lifecycle

- **Regions**: Serves `us-west-2` (`us-west`) by default on the hosted endpoint. When a custom `apiUrl` or `domain` is configured without an explicit `region` / `MEDO_REGION`, region placement reports `unknown`.
- **Lifetime**: Defaults to `300_000` ms (5 minutes) with a maximum of `86_400_000` ms (24 hours). `timeout` is forwarded to the server as given without client-side clamping; the server rejects values above the deployment maximum. `extendLifetime(ms)` extends the sandbox deadline relative to `getExpiresAt()`.
- **Pause / resume**: Preserves guest memory and running processes (`pauseCapabilities: { memory: true }`).
- **Snapshots**: Full memory + rootfs snapshots keep the source VM running and support instant multi-VM fanout restores (`scope: 'rootfs', memory: true, destroysSource: false, fork: true, readiness: 'immediate'`). Pass `scope: 'disk'` for fast filesystem-only snapshots.
- **Commands & OCI images**: Supports concurrent overlapping commands (`concurrentCommands: true`), unbounded foreground command execution (within sandbox lifetime), interactive processes (`startProcess`), and arbitrary public OCI images (`ociImages: true`).
- **Filesystem**: Direct `readFile`, `writeFile`, `mkdir`, `readdir`, `exists`, and `remove` over `sandbox-envd`. File reads and command/process output streams enforce `maxResponseBytes` (default 128 MiB).

## Configuration Options

```typescript
interface MedoConfig {
  /** MeDo API key (`X-API-Key`). Falls back to `MEDO_API_KEY`. */
  apiKey?: string;
  /** Explicit control-plane URL. Defaults to `https://api.sandbox.dev.medo.dev`. */
  apiUrl?: string;
  /** Public sandbox domain. Defaults to `sandbox.dev.medo.dev`. */
  domain?: string;
  /** Explicit data-plane URL or `{sandboxId}` template. Defaults to `https://sandbox.dev.medo.dev/envd`. */
  envdUrl?: string;
  /** Default template ID when neither `templateId`, `image`, nor `snapshotId` is passed. Defaults to `'base'`. */
  defaultTemplate?: string;
  /** Deployment region identifier. Defaults to `'us-west-2'` on the hosted endpoint. */
  region?: string;
  /** Default sandbox absolute lifetime (ms), forwarded as given. Defaults to `300_000`. */
  timeout?: number;
  /** Maximum sandbox lifetime (ms). Defaults to `86_400_000`. */
  maxLifetimeMs?: number;
  /** Request per-sandbox `X-Access-Token` enforcement. Defaults to `true`. */
  secure?: boolean;
  /** Maximum bytes buffered from a single file read or command/process output stream. Defaults to `134_217_728` (128 MiB). */
  maxResponseBytes?: number;
}
```

## Limitations

- Standard `sizeClass` on the hosted endpoint supports `xs` through `xl` (up to 8 vCPU / 16 GiB).
- `getUrl({ port })` resolves `https://<port>-<sandboxId>.<domain>` and requires a deployment with wildcard port routing enabled.
- Persistent standalone volumes (`provider.volume`) are not yet exposed via the ComputeSDK interface.
- Docker-in-sandbox (`dockerd`) is not currently enabled inside the hosted microVM guest container.
