# @computesdk/goldenhoop

Run commands in a self-hosted [GoldenHoop](https://github.com/mark0-cn/GoldenHoop)
Linux sandbox through its native HTTP API.

## Install

```bash
npm install computesdk @computesdk/goldenhoop
```

## Connect to a server

Start or obtain access to a [GoldenHoop installation](https://github.com/mark0-cn/GoldenHoop/blob/main/docs/quickstart.md).
The server operator supplies the API base URL, a Bearer token, an available
runtime profile, and an image allowed by that profile. The following example
uses a local gVisor profile and a workload image with Node.js and a POSIX shell.

```bash
export GOLDENHOOP_ENDPOINT=http://127.0.0.1:18080
export GOLDENHOOP_PROFILE=local-gvisor
export GOLDENHOOP_IMAGE=node:22-bookworm-slim
# Supply GOLDENHOOP_API_TOKEN through your application's secret configuration.
```

Use an HTTPS URL for remote access and the installation's TLS reverse proxy.
HTTP is accepted on loopback. Supply the base URL without `/v1`.

```typescript
import { compute } from 'computesdk';
import { goldenhoop } from '@computesdk/goldenhoop';

const client = compute({ provider: goldenhoop() });
const sandbox = await client.instances.create();
try {
  const result = await sandbox.runCommand('node -v');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

The same settings can be passed as `baseUrl`, `apiToken`, `profile`, and `image`.
The adapter keeps the token in the client-side Authorization header.
`requestTimeoutMs` defaults to 15 seconds per JSON request.
`waitTimeoutMs` defaults to 60 seconds for lifecycle operations and for observing
command results after the server-side command budget.

## Capabilities and limits

| Capability | GoldenHoop adapter |
| --- | --- |
| Create, lookup, list and destroy | Supported. Destroy waits for server-confirmed cleanup. Lookup and list hide collected sandbox records. |
| Foreground commands and live output | Supported. Uses `/bin/sh -c` inside the sandbox and reports stdout, stderr, and the observed process exit code. |
| Workspace files | UTF-8 read and write up to 16 MiB, list regular files and directories, check existence, create directories, and remove files in `/workspace`. |
| Background commands and interactive processes | Unavailable in this adapter. |
| Published port URLs, snapshots, templates and volume mounts | Unavailable in this adapter. Use `image` to select a workload image. |

The server accepts whole seconds for the process timeout and sandbox lifetime.
Set `timeout` to a positive multiple of 1,000 milliseconds. Set command
environment variables through `runCommand` options. The command working
directory stays under `/workspace`. Configure networking through the GoldenHoop
deployment.

If a mutation response is interrupted, the adapter reuses the same
idempotency key and request payload to recover the response. A
`GoldenHoopMutationUnknownError` exposes the key if the response cannot be
recovered within the deadline. Execution event reconnects use the last
consumed sequence. Incomplete results, truncated output, timeouts, and
cancellations are surfaced as errors.

## Tests

Run `pnpm --filter @computesdk/goldenhoop test` from the monorepo. For live
conformance, point the four GoldenHoop environment variables above at a test
installation and set `GOLDENHOOP_RUN_INTEGRATION=1`. The live suite exercises the
workspace under `/workspace`. Its detached execution and `/tmp` working-directory
cases are skipped for GoldenHoop.
