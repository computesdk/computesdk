# daemond

## 0.1.12

### Patch Changes

- 11dc99b: Keep the seed daemon running when a socket client disconnects while the daemon is writing to it. The unhandled socket error used to kill the daemon.

## 0.1.11

### Patch Changes

- 1de7f3a: Gzip the launcher runtime embedded in `daemonSeedScriptCommand` and inflate it with `node:zlib` on the box, so the base64 seed command fits under Modal's 64 KiB exec cap and E2B's 128 KiB single-argument cap.
- d7ebe84: Keep the delayed group `SIGKILL` for a timed-out job after its wrapper shell exits, so a descendant that ignores `SIGTERM` can't outlive the job's deadline.

## 0.1.10

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.

## 0.1.9

### Patch Changes

- 1fb3804: Raise the minimum supported Node.js version to 22 (root development floor 22.19.0); Node.js 18 and 20 are EOL.

## 0.1.8

### Patch Changes

- 7240d21: feat: sandbox egress router — `egress` option on `CreateSandboxOptions` plus a self-contained on-box MITM shim that terminates TLS for credentialed hosts and relays decrypted requests to an off-box credential injector; `sandbox.egress` reports `{ proxyUrl, caCertPath }` and `sandboxEgressEnvVars()` maps it to `HTTPS_PROXY`/`ALL_PROXY`/CA cert env vars

## 0.1.7

### Patch Changes

- f1a8578: Add `sandbox.startProcess()` for interactive long-running processes: daemond gains stdin-capable detached jobs (`stdin`/`closeStdin` messages, bounded output buffers, `command.stdin.closed` events), and the provider factory implements `startProcess` once for all providers.

## 0.1.6

### Patch Changes

- 1157237: Add `argvEncoding: "base64"` to `daemonSeedScriptCommand` so the seed launcher can be delivered through exec layers that re-split or collapse quotes, and add detached jobs (`exec` with `detach: true`) with `wait`/`status`/`kill` messages. Command results now carry `status: "running" | "exited"`, report `exitCode: null` instead of an invented code while running or when killed by a signal, and `kill` signals the whole process group.

## 0.1.5

### Patch Changes

- 7e65fe7: fix(daemond): bootstrap node into sandboxes that lack a JS runtime. `daemonSeedScriptCommand` now resolves node from PATH, a cached bootstrap under `~/.computesdk/daemond`, or a pinned static build fetched through whatever the image ships (curl, wget, busybox wget, python3), and exits 127 with a clear `daemond:` capability error when none of that works. `parseSeedInvocationOutput` and the factory's daemon path now include the raw output tail / stderr so failures are diagnosable from job logs.

## 0.1.4

### Patch Changes

- 1519626: Migrate `daemond` into the ComputeSDK pnpm monorepo under `packages/daemond` while keeping the same npm package name and API.

  Add monorepo test/typecheck wiring so `daemond` integration and type checks run in root CI pipelines.
