# @computesdk/boxlite

[BoxLite](https://github.com/boxlite-ai/boxlite) provider for ComputeSDK — hardware-isolated micro-VMs ("boxes") over the BoxLite REST API. This package talks to the API with `fetch` and has no BoxLite SDK dependency.

## Installation & Setup

```bash
npm install @computesdk/boxlite
```

Create a BoxLite API key in the BoxLite dashboard and add it to a `.env` file:

```bash
BOXLITE_API_KEY=your_boxlite_api_key
# Optional: point at a specific deployment (defaults to https://api.boxlite.ai)
BOXLITE_API_URL=https://api.boxlite.ai
```

## Usage

```typescript
import { boxlite } from '@computesdk/boxlite';

const compute = boxlite({
  apiKey: process.env.BOXLITE_API_KEY,
});

// Create a box with 4 vCPU / 8 GiB
const sandbox = await compute.instances.create({ sizeClass: 'lg' });

try {
  // Run a command
  const result = await sandbox.runCommand('node -v');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

## Configuration Options

```typescript
interface BoxLiteConfig {
  /** BoxLite API key - if not provided, will use BOXLITE_API_KEY env var */
  apiKey?: string;
  /** API base URL - if not provided, will use BOXLITE_API_URL env var, then https://api.boxlite.ai */
  baseUrl?: string;
  /** Default vCPUs for created boxes (default 1; BoxLite accepts 0.125-16) */
  cpus?: number;
  /** Default memory in MiB for created boxes (default 512; minimum 128) */
  memoryMib?: number;
  /** Default image (default 'node:22-alpine') */
  image?: string;
  /** Box lifetime in milliseconds. Ignored: BoxLite boxes run until deleted (idle auto-stop resumes on access). */
  timeout?: number;
}
```

Per-create overrides: `image` / `templateId` / `runtime` (choose the boot image, `python` picks `python:3.11-slim`), `cpus` / `vcpus` / `cpu`, `memoryMiB` / `memMiB` / `memory`, `envs`, `name`, and the standard `sizeClass` values `xs`–`2xl` (3xl is unsupported: BoxLite caps boxes at 16 vCPUs).

## How it maps to BoxLite

- **Lazy boot.** A created box answers immediately in `configured` state and initializes its VM on the first command (or an explicit `POST /start`). `create` returns as soon as the box is admitted; the first `runCommand` pays the boot. This matches the API's own execution model — there is no blocking wait-for-VM inside `create`.
- **Routing prefix.** Cloud deployments route workspaces under `/v1/{prefix}/boxes/…`. The prefix is discovered once per credential from `Principal.path_prefix` (`GET /v1/me`) and applied to every box-scoped call automatically.
- **Commands** run through the API's synchronous exec (`POST /exec` with `sync: true`): one HTTP request waits for exit and returns bounded stdout/stderr (up to 10 MiB per stream). `cwd` and `env` map to `working_dir` / `env`, `timeout` to `timeout_seconds` when it fits the API's 0.1–300 s window. A command with no timeout, or a longer one, runs as a shell job polled by short execs and is killed in the box at its deadline. A timeout returns exit code 124; no timeout means no kill. Servers that predate sync exec fall back to polling the execution's status; output capture is unavailable in that path.
- **`background: true`** wraps the command in `nohup … &` so `runCommand` returns immediately.
- **Filesystem** operations run as shell commands through sync exec (`base64` transport for reads/writes, POSIX-sh directory listing that works on busybox images). A read whose base64-encoded output exceeds the 10 MiB capture limit (~7.5 MiB of raw file) throws — chunk large files instead.
- **Destroy** uses `DELETE ?force=true` so a running VM is removed in one call; destroying an already-gone box is a no-op.
- **pause/resume** map to BoxLite `stop`/`start`: the VM is torn down and the box restarts on the next access (memory does not survive; disk does). Idle boxes are also auto-stopped after 900 s by default and auto-resumed on access — pass `keepAwake: true` at create to disable the auto-stop.
- **Preview URLs** are not supported: BoxLite exposes ports through its network tunnel endpoint, not through the REST API's response surface.

## Requirements on images

`runCommand` needs a shell in the image, and the default image `node:22-alpine` exists so Node-based probes (`node -v`) work out of the box. Any OCI image reference can be passed via `image`.
