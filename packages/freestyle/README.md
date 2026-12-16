# @computesdk/freestyle

[Freestyle](https://www.freestyle.sh) provider for ComputeSDK — full Linux virtual machines designed for long-running, complex agent tasks, with instant startup, persistence, and cheap snapshotting.

## Installation

```bash
npm install @computesdk/freestyle

# .env
FREESTYLE_API_KEY=your_freestyle_api_key
```

Freestyle base images ship no language runtime, so the **first** sandbox on an account bakes a Node + Python snapshot once (~20 s) and every sandbox after boots from it in ~200–300 ms. Set `FREESTYLE_SNAPSHOT_ID` (or the `snapshotId` option) to your own snapshot to skip baking.

## Usage

```typescript
import { freestyle } from '@computesdk/freestyle';

const compute = freestyle({ apiKey: process.env.FREESTYLE_API_KEY });

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('node -v');
console.log(result.stdout); // "v22.19.0\n"

// Full native filesystem — Freestyle VMs are real Linux guests
await sandbox.filesystem.writeFile('/tmp/app.js', 'console.log("hi")');
console.log(await sandbox.filesystem.readFile('/tmp/app.js'));

await sandbox.destroy();
```

## Configuration

```typescript
interface FreestyleConfig {
  /** Freestyle API key. Falls back to FREESTYLE_API_KEY. */
  apiKey?: string;
  /** Snapshot every sandbox boots from. Falls back to FREESTYLE_SNAPSHOT_ID; auto-baked when unset. */
  snapshotId?: string;
  /** API base URL. Falls back to FREESTYLE_API_URL, then the SDK default. */
  baseUrl?: string;
  /** Seconds without network activity before Freestyle pauses the VM (default 300; -1 never). */
  idleTimeoutSeconds?: number;
  /** Unused. Commands are killed only at a `runCommand` `timeout` (up to 24h per call); a create `timeout` becomes the VM's `ttlSeconds`. */
  timeout?: number;
  /** Keep the VM after it stops instead of deleting it (default: kept 5 min after stop/pause, so it can be resumed). */
  persistent?: boolean;
  /** Outbound firewall. Defaults to allow-all outbound; pass { rules: [] } to seal. */
  firewall?: { rules: unknown[] };
}
```

## Capabilities

| Feature | Support |
|---|---|
| `runCommand` | ✅ |
| Filesystem: read, write, readdir, mkdir, exists, remove | ✅ (native) |
| Snapshots: create, list, delete | ✅ |
| Reconnect by id (`compute.instances.getById`) | ✅ |
| List sandboxes | ✅ (VMs this provider created) |
| Long-running commands (`timeout` up to 24h) | ✅ |
| Standard sizes (`sizeClass: 'lg' \| 'xl'`) and `cpu` / `memory` (MiB) | ✅ (grow-only from the 4 vCPU / 8 GiB runtime snapshot) |
| Pause / resume (`getInstance().pause()` / `.start()`) | ✅ (default sandboxes; `ephemeral: true` VMs cannot pause) |
| `getUrl` (per-port URL) | ❌ — map a domain via [`freestyle.domains`](https://docs.freestyle.sh) |

CPU and memory requests must be at least the snapshot's existing resources:
Freestyle can only grow a VM. A smaller requested axis fails creation and the
new VM is deleted, rather than silently keeping the larger snapshot resources.
For custom snapshots (including `FREESTYLE_SNAPSHOT_ID`), use native `cpu` and
`memory` options; standard size classes apply only to the default runtime snapshot.
See [Freestyle resizing](https://www.freestyle.sh/docs/vms/lifecycle#resize).

## License

MIT

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
