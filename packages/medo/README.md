# @computesdk/medo

[MeDo](https://medo.dev/) Sandbox provider for [ComputeSDK](https://www.computesdk.com). Run commands, manage files, snapshot/restore memory or filesystems, pause/resume, and boot arbitrary OCI images inside isolated microVMs.

## Why MeDo

- **Fast** — Sub-second microVM startup, copy-on-write memory and disk snapshots with instant multi-VM fanout restores, and a low-latency direct filesystem and streaming command API.
- **Open & Portable** — Built to avoid runtime and cloud lock-in:
  - **Multiple isolation runtimes**: Supports Firecracker microVMs (default on the hosted endpoint), QEMU/KVM (including Kata Containers), and gVisor / Kubernetes `RuntimeClass` runtimes.
  - **Multi-cloud & self-hosted**: Runs on AWS, GCP, and other clouds or private infrastructure. Point `@computesdk/medo` at any deployment via `MEDO_API_URL` / `MEDO_ENVD_URL`.
  - **Flexible file storage backends**: Infrastructure deployments support S3-compatible object storage (AWS S3, GCS S3-compatible, MinIO, etc.), Kubernetes CSI/PVC and thin-provisioned block volumes, NFS / cloud shared filesystems, and local copy-on-write storage. *(The hosted ComputeSDK endpoint uses ephemeral CoW storage with snapshots; standalone `provider.volume` APIs are not yet exposed.)*
- **Battle-tested on real-world workloads** — Built for and proven in production by [MeDo](https://medo.dev/), running real full-stack application generation, package installs, builds, iterative code edits, and concurrent multi-step agent tool calls—not just synthetic benchmarks.
- **Full-featured ComputeSDK integration** — Zero third-party runtime SDK dependencies (Node 18+ native `fetch`), dynamic `sizeClass` (`xs`–`xl`) without per-size template pre-builds, streaming & concurrent commands, interactive processes, direct filesystem API, memory & disk snapshots, memory-preserving pause/resume, arbitrary public OCI image boot, and per-sandbox `X-Access-Token` authentication enabled by default.

## Installation

```bash
npm install @computesdk/medo computesdk
```

## Configuration

Visit [medo.dev](https://medo.dev/) (or contact `miaoda@baidu.com`) to obtain an API key, then set:

```bash
MEDO_API_KEY=your_medo_api_key
```

Optional overrides for custom or self-hosted deployments:

```bash
# MEDO_API_URL=https://api.sandbox.dev.medo.dev
# MEDO_ENVD_URL=https://sandbox.dev.medo.dev/envd
# MEDO_DOMAIN=sandbox.dev.medo.dev
# MEDO_REGION=us-west-2
```

| Config Field | Environment Variable | Default | Description |
|---|---|---|---|
| `apiKey` | `MEDO_API_KEY` | — | API key sent in `X-API-Key` |
| `apiUrl` | `MEDO_API_URL` | `https://api.sandbox.dev.medo.dev` | Control-plane base URL |
| `envdUrl` | `MEDO_ENVD_URL` | `https://sandbox.dev.medo.dev/envd` | Data-plane URL or `{sandboxId}` template |
| `domain` | `MEDO_DOMAIN` | `sandbox.dev.medo.dev` | Public sandbox domain |
| `defaultTemplate` | `MEDO_TEMPLATE_ID` | `'base'` | Default template when `templateId`/`image`/`snapshotId` are omitted |
| `region` | `MEDO_REGION` | `'us-west-2'` | Deployment region identifier |
| `timeout` | — | `300000` (5m) | Default absolute sandbox lifetime (ms), forwarded to the server as given |
| `maxLifetimeMs` | — | `86400000` (24h) | Declared maximum absolute sandbox lifetime (ms) |
| `secure` | — | `true` | Request per-sandbox `X-Access-Token` on create |
| `maxResponseBytes` | — | `134217728` (128 MiB) | Maximum bytes buffered per file read or command/process output stream |

## Usage

```typescript
import { medo } from '@computesdk/medo';

const compute = medo({
  apiKey: process.env.MEDO_API_KEY,
});

// Create an XL (8 vCPU / 16 GiB) sandbox
const sandbox = await compute.instances.create({ sizeClass: 'xl' });

// Run a command with live output
const result = await sandbox.runCommand('node -v', {
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(result.stdout);

// Filesystem operations
await sandbox.filesystem.writeFile('/workspace/hello.txt', 'Hello from MeDo!');
const content = await sandbox.filesystem.readFile('/workspace/hello.txt');

// Snapshot (full memory+rootfs by default, or scope: 'disk' for FS-only)
const snap = await compute.snapshot.create(sandbox.instanceId, { name: 'checkpoint-1' });
const clone = await compute.instances.create({ snapshotId: snap.id });

// Pause / resume with memory preserved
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

## Supported Capabilities

| Capability | Support | Notes |
|---|---|---|
| Lifecycle (`create`, `getById`, `list`, `destroy`, `getInfo`) | Yes | Includes `getExpiresAt()` and `extendLifetime(ms)` |
| Standard sizes (`sizeClass`) | `xs`–`xl` | Dynamic 1 vCPU / 1 GiB up to 8 vCPU / 16 GiB (10 GiB disk), no per-size templates needed |
| Commands & processes | Yes | Live streaming, `stdin`, signals, concurrent commands (`concurrentCommands: true`), timeout exit `124` |
| Filesystem | Yes | Native `readFile`, `writeFile`, `mkdir`, `readdir`, `exists`, `remove` over `sandbox-envd` |
| Snapshots | Yes | Full memory + rootfs (source kept running, immediate fanout) and `scope: 'disk'` FS-only snapshots |
| Pause / resume | Yes | Preserves guest memory and running processes (`pauseCapabilities: { memory: true }`) |
| Dynamic OCI images | Yes | Boot public OCI images via `instances.create({ image })` (`ociImages: true`) |
| Port URLs (`getUrl`) | Deployment-dependent | Resolves `https://<port>-<sandboxId>.<domain>`; requires wildcard port routing on the target deployment |
| Standalone volumes (`provider.volume`) | Not yet | Platform deployments support CSI/PVC, S3-compatible, and NFS/shared storage; ComputeSDK volume API is not yet exposed |

## Limitations

- Standard `sizeClass` on the hosted endpoint supports `xs` through `xl` (up to 8 vCPU / 16 GiB); `2xl` and `3xl` report `unsupported`.
- `timeout` is forwarded to the server as given without client-side clamping; the server rejects values above the deployment maximum.
- `getUrl({ port })` requires a deployment with wildcard port routing enabled.
- Persistent standalone volumes (`provider.volume`) are not yet exposed via the ComputeSDK interface.
- Docker-in-sandbox (`dockerd`) is not currently enabled inside the hosted microVM guest container.
