# @computesdk/amber

[Amber Level 0](https://sandbox.agent.cloud) provider for ComputeSDK. It creates hardware-isolated microVM sandboxes, executes commands through Amber's direct Door transport, and moves files with verified byte counts and SHA-256 digests.

The adapter has no Amber SDK dependency. Its control-plane and Door clients use Node.js built-ins, verify signed placement tokens with pinned Ed25519 keys, and verify the Door certificate's SPKI and validity dates before sending a pass or any HTTP bytes.

## Installation and setup

```bash
npm install computesdk @computesdk/amber
```

Sign in with the Amber CLI so `~/.amber/key` exists, or set an API key:

```bash
export AMBER_API_KEY="your_amber_api_key"
```

Credential precedence is `apiKey`, `AMBER_API_KEY`, then `~/.amber/key`. Site URL precedence is `siteUrl` or `baseUrl`, `AMBER_SITE_URL`, `AMBER_SITE_URL` in `~/.amber/door`, then `https://sandbox.agent.cloud`.

## Usage

```typescript
import { amber } from '@computesdk/amber';

const compute = amber({
  apiKey: process.env.AMBER_API_KEY,
});

const sandbox = await compute.instances.create({ sizeClass: 'md' });
try {
  const result = await sandbox.runCommand('node -v');
  console.log(result.stdout);

  await sandbox.filesystem.writeFile('/tmp/demo/hello.txt', 'hello from Amber');
  console.log(await sandbox.filesystem.readFile('/tmp/demo/hello.txt'));
} finally {
  await sandbox.destroy();
}
```

## Configuration

```typescript
interface AmberConfig {
  apiKey?: string;
  siteUrl?: string;
  baseUrl?: string;
  network?: 'default' | 'public';
  size?: 'mu' | 's' | 'm' | 'l';
  ttlSeconds?: number | null;
  timeout?: number;
  passPubkeys?: string;
}
```

`passPubkeys` is a test and staging override. Production callers should use the built-in pinned Amber signing key.

## Sizes and networking

| ComputeSDK size | Amber size | Resources |
| --- | --- | --- |
| `xs`, `sm` | `mu` | 1 vCPU, 2 GiB |
| `md` | `s` | 2 vCPU, 4 GiB |
| `lg` | `m` | 4 vCPU, 8 GiB |
| `xl` | `l` | 8 vCPU, 16 GiB |

`2xl` and `3xl` are unsupported because Amber Level 0's largest discrete microVM is `l`.

The default Level 0 network is non-public but still permits the Amber model gateway. Use `egress: 'public'` or `network: 'public'` when the sandbox needs public egress. The adapter rejects `egress: 'none'` because that name would incorrectly promise complete zero-network isolation.

## Commands, files, and lifecycle

- `runCommand` supports `cwd`, `env`, millisecond timeouts, output callbacks, and native detached background execution.
- Files use Amber's `copy-in` and `copy-out` frame streams. Writes create parent directories. Reads and writes reject mismatched byte counts or SHA-256 digests.
- `mkdir`, `readdir`, `exists`, and `remove` safely quote paths, including whitespace and leading dashes.
- Create defaults to a one-hour lease. `timeout` sets the create lease, and `extendLifetime(ms)` extends it from now.
- `getById`, `list`, and `destroy` use the account's Amber site routes. Destroying a missing sandbox is a no-op.
- Preview URLs are not exposed by this provider.

## Native fork

Amber's copy-on-write fork creates a running child rather than a separately managed snapshot object. It is available without changing ComputeSDK core through the native handle:

```typescript
import type { AmberSandbox } from '@computesdk/amber';

const native = sandbox.getInstance<AmberSandbox>();
const child = await native.fork({ name: 'branch' });
try {
  console.log((await child.exec('cat /workspace/state')).stdout);
} finally {
  await child.destroy();
}
```

`instances.create({ snapshotId: existingAmberSandboxId })` also maps to an Amber fork. Forks inherit the parent's network mode, so `snapshotId` cannot be combined with `network` or `egress` overrides. The adapter does not claim ComputeSDK snapshot-manager support because Amber's primitive returns a live sandbox and has no independent snapshot resource to list.
