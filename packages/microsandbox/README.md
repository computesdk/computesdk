# @computesdk/microsandbox

Microsandbox provider for ComputeSDK. It runs the same sandbox API against hardware-isolated local microVMs or microsandbox cloud.

## Requirements

- Node.js 22 or newer
- Cloud backend: microsandbox cloud access and an API key (or configured profile)
- Local backend: macOS on Apple Silicon, Linux with KVM, or Windows with Windows Hypervisor Platform

## Installation

```bash
npm install computesdk @computesdk/microsandbox
```

## Cloud quick start

Cloud is the default backend. Pass an API key directly or omit it to resolve `MSB_API_KEY` (with optional `MSB_API_URL`) or `MSB_PROFILE`:

```typescript
import { compute } from 'computesdk';
import { microsandbox } from '@computesdk/microsandbox';

compute.setConfig({
  provider: microsandbox({
    apiKey: process.env.MSB_API_KEY,
    image: 'node:22',
  }),
});

const sandbox = await compute.instances.create();
const result = await sandbox.runCommand('node --version');
console.log(result.stdout);
await sandbox.destroy();
```

## Local quick start

Select the local backend explicitly when the sandbox should run on the calling machine. Local mode does not require an account or API key:

```typescript
import { compute } from 'computesdk';
import { microsandbox } from '@computesdk/microsandbox';

compute.setConfig({
  provider: microsandbox({
    backend: 'local',
    image: 'node:22',
    ports: [{ host: 3000, guest: 3000 }],
  }),
});

const sandbox = await compute.instances.create();
await sandbox.filesystem.writeFile('/tmp/hello.js', 'console.log("hello")');
console.log((await sandbox.runCommand('node /tmp/hello.js')).stdout);
await sandbox.destroy();
```

Calling `microsandbox()` with no configuration checks `MSB_API_KEY`, `MSB_PROFILE`, and the active saved cloud profile. If none resolves to cloud, the provider reports how to configure cloud or opt into `backend: 'local'` instead of silently falling back to local.

Use a named cloud profile instead of an API key when appropriate:

```typescript
const provider = microsandbox({ profile: 'production' });
```

Each provider instance owns an isolated context, so multiple API keys, cloud profiles, endpoints, and mixed local/cloud providers can run concurrently in the same Node.js process.

## Configuration

```typescript
interface MicrosandboxConfig {
  backend?: 'cloud' | 'local';         // Defaults to cloud
  apiKey?: string;                     // Falls back to MSB_API_KEY
  apiUrl?: string;                     // Optional endpoint override; requires apiKey
  profile?: string;                    // Named cloud profile; mutually exclusive with apiKey/apiUrl
  computeType?: 'performance' | 'shared'; // Cloud compute tier (cloud backend only)
  requestTimeoutMs?: number;           // Cloud HTTP request timeout in ms (cloud backend only)
  home?: string;                       // Custom local home directory (local backend only)
  configPath?: string;                 // Custom local config file path (local backend only)
  image?: string;
  cpus?: number;
  memoryMib?: number;
  rootDiskMib?: number;
  ephemeral?: boolean;                 // Delete on stop; defaults to true
  workdir?: string;
  namePrefix?: string;
  ports?: Array<number | { host: number; guest: number; bind?: string }>;
  timeout?: number;                    // Idle and command timeout in milliseconds; defaults to 900_000 (15 minutes)
  pullPolicy?: 'always' | 'if-missing' | 'never';
  networkEnabled?: boolean;
}
```

Per-sandbox `image`, `templateId`, `runtime` (`node` or `python`), `snapshotId`, `cpus`, `vcpus`, `memory`, `memoryMb`, `memoryMiB`, `memoryMib`, `memMiB`, `diskMiB`, `diskMb`, `rootDiskMib`, `ephemeral`, `timeout`, `name`, `directory`, `envs`, `metadata`, `volumes` (including `readOnly`), and `ports` options override or extend provider defaults where applicable.

`sandbox.getInstance()` returns the native `microsandbox` `Sandbox` handle directly.

## Backend support

| Method | Local | Cloud |
|---|---|---|
| `create`, `getById`, `list`, `destroy` | Yes | Yes |
| `runCommand` and live output callbacks | Yes | Yes |
| `startProcess` | Native | Shell fallback |
| `pause` / `resume` | Yes (memory preserved) | Yes (disk preserved, `ephemeral: false`) |
| `filesystem` | Yes | Yes |
| `volume` | Yes (directory or `kind: 'disk'`) | Yes (directory volumes, GiB quotas) |
| `snapshot` | Yes (live full memory + fork) | Yes (live disk + fork) |
| `getInfo` | Yes | Yes |
| `getUrl` | Yes (pre-declared ports) | Not available |

Sandboxes are ephemeral by default and are deleted when they stop, with a 15-minute default idle timeout. Set `ephemeral: false` to retain a sandbox after stopping (required to snapshot a stopped cloud sandbox, or on older cloud backends without live capture), and pass `timeout` (in milliseconds) to override the idle and default command timeout.

## License

MIT

---

[Sandbox providers](https://www.computesdk.com/providers/sandboxes) · [Sandbox Router](https://www.computesdk.com/sandbox-router)
