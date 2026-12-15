# @computesdk/mosaic

## 0.1.47

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.1.46

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.1.45

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.1.44

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.1.43

### Patch Changes

- 15f3940: Return long (detached) commands once the command exits, even when it leaves background processes running. Previously a command such as `nohup worker & echo started` with a timeout of 60s or more waited until its timeout.

## 0.1.42

### Patch Changes

- e3e15cd: Forward `CreateInstanceOptions.timeout` as `max_lifetime_seconds` on `POST /v1/sandboxes` so Mosaic enforces caller-specified sandbox deadlines even while commands remain active, without shortening the create HTTP wait below the caller's timeout or `requestTimeoutMs`.
- e3e15cd: Implement persistent volume CRUD (`volume.create`, `volume.get`, `volume.list`, `volume.delete`) and unified `CreateInstanceOptions.volumes` mount forwarding in `@computesdk/mosaic`.

## 0.1.41

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.1.40

### Patch Changes

- dcf0a6e: - Run long `runCommand` calls (`timeout >= 60_000` ms, non-background) via Mosaic's durable process API (`POST /v1/sandboxes/{id}/processes` + polling `/logs` and `/processes/{id}`) with idempotent starts, OS-agnostic stdin EOF, bounded transient-error retries, best-effort post-start cleanup, and `/exec` fallback when detached start is refused.
  - Add `RequestQueue` with opt-in `requestQueuePolicy: 'exec-first'`, abort-while-queued handling, microtask slot reservation, and `diagnostics_channel` telemetry.
  - Support direct OCI image boot on `POST /v1/sandboxes` (`options.image` with `:`, `/`, or `@` -> `{ image }` with 210s default timeout and `sizeClass` support; bare names stay on `snapshot_id`).
  - Route all guest-served filesystem roots (`/workspace`, `/tmp`, `/app`, `/opt`, `/mnt`, `/home/*`, `/shared/*`) through Mosaic's native files API with in-place 6 MiB append writes, native `exists()`, idempotent `remove()`, `/workspace` root guard, and `0700` `/tmp` staging + null-delimited `readdir` shell fallbacks.

## 0.1.39

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.1.38

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.1.37

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.1.36

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.1.35

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.1.34

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.1.33

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.1.32

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.1.31

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 0.1.30

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.1.29

### Patch Changes

- 81b4289: Map standard sizes for Mosaic: `sm`-`2xl` boot their exact `vcpu`/`memory_mb` shape (`xl`/`2xl` on template `base`), `xs` boots the 1 vCPU / 1 GiB environment `csdk-node22-1cpu-1gb` (override with `sizeTemplates`), and `3xl` is unsupported.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.1.28

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.1.27

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.1.26

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.1.25

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.1.24

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.1.23

### Patch Changes

- 1904e82: `runCommand({ background: true })` launches the command detached through the shell process tier instead of Mosaic's durable process API, so `pause()` no longer refuses with 409 `sandbox_busy` while it runs; the process survives pause/resume. The returned `stdout` is the shell job id.
- 1904e82: Mosaic instances expose native `pause()`/`resume()` (memory and processes survive), and snapshots declare their capabilities: whole rootfs plus memory, source keeps running. The shared conformance suite now runs live against Mosaic.
- 1904e82: Read and write files of any size through ranged and staged files-API requests instead of oversized exec bodies, read through symlinks, and expose native `pause()`/`resume()` on the sandbox handle.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.1.22

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.1.21

### Patch Changes

- d6bcf42: Forward `memoryMb`/`vcpu` in `template.create` so sized environments (e.g. the 16384 MiB / 8 vCPU build shape) can be built through the SDK. The gateway validates the pair against the supported shapes published by `GET /v1/limits`.

## 0.1.20

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.1.19

### Patch Changes

- e3f821f: Recognize the full stock template list the API serves (`base`, `node-20/22/26`, `node-22-agents`, `python-3.11/3.14`) instead of only `node-20`/`python-3.11`. Stock ids other than those two were mis-routed to `snapshot_id` at create time, so `templateId: 'node-22-agents'` (the image with pinned coding agents) and the other public templates could not be booted.

## 0.1.18

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.1.17

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.1.16

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.1.15

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.1.14

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.1.13

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.1.12

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.1.11

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.1.10

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.1.9

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.1.8

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.1.7

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.1.6

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.1.5

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.1.4

### Patch Changes

- a4bc147: Bound how many HTTP requests the Mosaic provider keeps in flight, so a burst of concurrent sandbox creates no longer becomes a burst of TLS handshakes. Configurable with `maxConcurrentRequests` (default 32; `Infinity` restores the previous behaviour).

## 0.1.3

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.1.2

### Patch Changes

- 1665ea4: Support previews, filesystem, snapshots and image templates, and give sandboxes network access by default

## 0.1.1

### Patch Changes

- 59d39e1: Add the Mosaic sandbox provider for Firecracker-based command-execution environments.
