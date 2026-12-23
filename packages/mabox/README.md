# @computesdk/mabox

[Mabox](https://github.com/openma-ai/mabox) provider for ComputeSDK. Runs hardware-isolated Firecracker microVM sandboxes with Golden Snapshot instant restore, memory-preserving pause/resume, zero-freeze live disk snapshots, RFC 9110 Range-striped binary file transfers, and persistent block volumes.

The adapter talks directly to Mabox's Control Plane (`/v1/*`) and zero-DB Edge Data Plane (`/_mabox/agent/*`) over persistent HTTP/HTTPS keep-alive pools with zero external vendor SDK dependencies.

## Installation

```bash
npm install computesdk @computesdk/mabox
```

Set your Mabox API key and endpoint:

```bash
export MABOX_API_KEY=your_mabox_api_token
export MABOX_API_URL=https://api.mabox.dev
```

## Usage

```typescript
import { mabox } from '@computesdk/mabox';

const compute = mabox({});
const sandbox = await compute.instances.create({ sizeClass: 'md' }); // 2 vCPU / 4 GiB

const result = await sandbox.runCommand('uname -a');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello from Mabox!');
const content = await sandbox.filesystem.readFile('/tmp/hello.txt');
console.log(content);

await sandbox.destroy();
```

### Configuration

```typescript
interface MaboxConfig {
  /** Bearer API token. Falls back to MABOX_API_KEY, then MABOX_CONTROL_API_TOKEN. */
  apiKey?: string;
  /** Control plane / unified HTTPS URL. Falls back to MABOX_API_URL, MABOX_CONTROL_URL, or https://api.mabox.dev. */
  apiUrl?: string;
  /** Optional explicit Edge Data-Plane URL (defaults to apiUrl for HTTPS endpoints not on :8443). */
  edgeUrl?: string;
  /** Optional wildcard preview domain for <port>-<sandbox>.<domain> URLs. */
  previewDomain?: string;
  /** Tenant namespace (falls back to MABOX_TENANT, then "default"). */
  tenant?: string;
  /** Default rootfs image ref when neither image nor templateId is specified. */
  imageRef?: string;
  /** Default Golden Snapshot profile name (default: "default"). */
  profile?: string;
  /** Snapshot mode: "live_disk" (zero-freeze, default) or "pause" (memory + disk checkpoint). */
  snapshotMode?: 'live_disk' | 'pause';
  /** OCI boot mode: "template" (direct cold boot + background Golden Snapshot bake, default) or "direct". */
  ociMode?: 'template' | 'direct';
}
```

### Supported features

- **Standard sizes**: `xs` through `3xl` (exact `vcpu_count` / `memory_mib`, up to 32 vCPUs / 64 GiB RAM) plus optional `diskGb` / `diskSizeMib`.
- **Golden Snapshots & OCI images**: Automatically matches discovered Golden Snapshot profiles from `/v1/profiles`, and supports booting `image` (`oci://...`) or `templateId`.
- **Pause & resume**: Full Firecracker memory + disk checkpointing (`pauseCapabilities: { memory: true }`).
- **Snapshots & fork**: Zero-freeze live disk snapshots (`compute.snapshot.create` / `list` / `delete`) and instant `create({ snapshotId })` fork/restore.
- **Persistent volumes**: `compute.volume.create` / `get` / `list` / `delete` and create-time `volumes` mounts.
- **Edge filesystem**: Binary `/fs/raw` upload and zero-HEAD RFC 9110 `Range`-striped downloads.
