# @computesdk/archil

## 0.4.52

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.4.51

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.4.50

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.4.49

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.4.48

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.4.47

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.4.46

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.4.45

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.4.44

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.4.43

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.4.42

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.4.41

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.4.40

### Patch Changes

- b9a5708: Add standard US regions (`us`, `us-east`, `us-central`, `us-south`, `us-west`) as an opt-in `regionClass` create option (one area or an ordered list; a preference unless `regionMode: 'only'`), with `provider.regions` placement declarations for Vercel, Blaxel, Modal, Daytona, Agent37, Archil, E2B and Styne. The hosted platform provider forwards `regionClass` and `regionMode`.
- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.4.39

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 0.4.38

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.4.37

### Patch Changes

- 2daa588: Resolve relative paths from `/` for `filesystem.readFile` and `filesystem.writeFile` on persistent VMs, as `mkdir`, `readdir`, `exists` and `remove` already do. The Archil SDK rejects relative paths, so these calls failed outright.

## 0.4.36

### Patch Changes

- eaec2cd: Add the `3xl` standard size (32 vCPU / 64 GiB). Size mappings can now record the provider's listed shape in `resolved` (including `diskMiB`). vCPU picks the size: a shape needs at least the size's vCPU and fewer than the next size's. Memory is a floor with a 10% tolerance (`INSTANCE_SIZE_MEMORY_TOLERANCE`): extra RAM is allowed, and RAM below the size needs `belowStandard` with the provider limit and is recorded as `memoryShortfallMiB`. Archil `3xl` is now supported (32 vCPU / 64 GiB); Namespace maps `xs` to its 1x2 minimum shape and `3xl` to 32x64.
- ea30b6e: Archil `sizeClass` now maps `xs` (1 vCPU / 1 GiB), `2xl` (16 vCPU / 32 GiB) and `3xl` (32 vCPU / 64 GiB) in addition to `sm`–`xl`, using exact `vcpus`/`memoryMiB`. `3xl` maps to 32 vCPU / 64 GiB, Archil's maximum.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.4.35

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.4.34

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.4.33

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.4.32

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.4.31

### Patch Changes

- 4e99a2e: Preserve Archil-native CPU and memory fields, nested sandbox shapes, and memory aliases when creating persistent VMs so an explicit resource request cannot silently fall back to the default shape.

## 0.4.30

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.4.29

### Patch Changes

- 1904e82: Native pause/resume as `instance.pause()`/`resume()` (memory and processes survive), with declared `pauseCapabilities` and `snapshot.capabilities` (rootfs forks that keep memory; the source keeps running).
- 1904e82: Persistent sandboxes expose `pause()`/`resume()` on the instance handle (`sandbox.getInstance()`), and exec-mode commands export env vars instead of prefixing them, so compound commands like `(a; b)` or `{ a; }` no longer fail with a shell syntax error.
- 1904e82: **Breaking default:** `archil()` now creates persistent Archil VMs. `sandbox.create()` with no disk id provisions a VM (honoring `name`, `baseImage`/`image`, `env`, `vcpus`/`memoryMiB` or `sizeClass`, and `timeout`/`maxTtlSeconds`), and `getById`, `list` and `destroy` operate on VMs. Commands, streaming and `startProcess` run on Archil's native process API, with `env` and `cwd` applying to every part of compound commands. Snapshots are paused VM forks that can now be listed, and `create({ snapshotId })` restores them.

  The disk exec mode is opt-in: pass `archil({ execution: 'exec' })` (or set `ARCHIL_EXECUTION=exec`) together with `create({ diskId })`. Passing `diskId` without opting in now throws instead of returning a disk handle.

- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.4.28

### Patch Changes

- 24803d6: Add additive standard CPU/RAM sizeClass requests, immutable pure provider capability resolution and request metadata, with typed pre-create failures instead of silently ignored or default-sized requests. Initially map sm/md/lg/xl for Namespace Linux amd64 and new Archil persistent VMs; preserve every legacy create path without sizeClass. Other mappings remain explicitly unknown; no builds, live availability checks, or consumer migrations are performed.
- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.4.27

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.4.26

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.4.25

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.4.24

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.4.23

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.4.22

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.4.21

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.4.20

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.4.19

### Patch Changes

- 1909aad: Stop running Archil sandboxes before deleting them on `destroy` and `snapshot.delete`; Archil rejects deleting a live sandbox.
- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.4.18

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.4.17

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.4.16

### Patch Changes

- ecde591: Fix snapshot handling in the Blaxel, Archil, and Namespace providers

  - `@computesdk/blaxel`: `sandbox.create({ snapshotId })` now forks a new
    sandbox from the workspace snapshot via `Snapshot.get(id).fork(...)`
    instead of treating the id as a live sandbox (`sandboxId` still resumes a
    live sandbox). The snapshot manager now maps to Blaxel's real snapshot
    resources (`Snapshot.create/list/delete`, `sandbox.snapshots`) instead of
    treating sandbox instances as snapshots.
  - `@computesdk/archil`: `sandbox.create({ snapshotId })` forks a new sandbox
    from the source sandbox via `POST /api/sandboxes/{id}/fork` (persistent
    mode); `sandboxId` attaches to a live sandbox or disk. Added a snapshot
    manager where `create` forks the source sandbox and `delete` removes the
    backing sandbox (snapshot listing is unsupported — Archil has no snapshot
    resource).
  - `@computesdk/namespace`: `sandbox.create({ snapshotId })` restores
    filesystem state by attaching a new PERSISTENT volume seeded via
    `VolumeRequest.from_snapshot_id` (mounted at `/computesdk-data`). Added a
    snapshot manager over the `StorageService` API: `list` enumerates
    persistent-volume snapshots and `delete` abandons one. `create` throws —
    Namespace snapshots are captured automatically on instance shutdown, never
    on demand.

## 0.4.15

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.4.14

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.4.13

### Patch Changes

- 0732fed: Add `execution: "persistent"` mode to the Archil provider: `create` provisions a
  persistent Archil sandbox VM (waited to `running`), `runCommand` uses the
  sandbox's interactive process API over a short-lived WebSocket connection
  (fresh connection URL per command), `getById` auto-resumes paused sandboxes,
  `destroy` deletes the sandbox, and `getUrl` resolves published endpoints.
  Default `execution: "exec"` behavior is unchanged.

  Also adds `ephemeral?: boolean` to the shared `CreateSandboxOptions` as the
  standard flag for providers with both ephemeral and persistent compute
  surfaces, and wires it through every dual-mode provider:

  - Archil: `ephemeral: true` -> exec-mode disk handle, `false` -> persistent VM.
  - Upstash: `ephemeral` -> `EphemeralBox`/`Box` (unchanged semantics, now typed).
  - Cloud Run: `ephemeral` overrides configured `executionMode` per sandbox
    (`true` -> `ephemeral`, `false` -> `stateful`).
  - Freestyle: `ephemeral` overrides configured `persistent` per sandbox
    (`true` -> deleted on stop, `false` -> kept).

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.4.12

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.4.11

### Patch Changes

- 4e6aec8: feat(archil): use the official `disk` client instead of hand-rolled fetch calls

  Replaces the provider's bespoke `callApi` helper with Archil's official `disk`
  package (`^1.1.2`), so auth headers, response envelopes, and endpoint paths are
  maintained upstream rather than duplicated here.

## 0.4.10

### Patch Changes

- 3a3cfa7: Support large filesystem reads, chunk large writes, and reject writes to directory paths.

## 0.4.9

### Patch Changes

- 0f3660c: perf(archil): skip disk lookup on create

  `provider.sandbox.create()` no longer fetches the disk before returning, and `getInfo()` derives metadata from the disk handle when full disk metadata is not available.

## 0.4.8

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.4.7

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.4.6

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - @computesdk/provider@2.1.3

## 0.4.5

### Patch Changes

- computesdk@4.1.2
- @computesdk/provider@2.1.2

## 0.4.4

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1
  - @computesdk/provider@2.1.1

## 0.4.3

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0
  - @computesdk/provider@2.1.0

## 0.4.2

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0
  - @computesdk/provider@2.0.0

## 0.4.1

### Patch Changes

- Updated dependencies [3ef4817]
- Updated dependencies [371f667]
  - @computesdk/provider@1.4.0
  - computesdk@3.0.0

## 0.4.0

### Minor Changes

- f5e369c: Refine Archil sandbox API to strict disk-id semantics.

  - `create()` now requires a top-level `diskId` option (no metadata wrapper).
  - `getById()` now resolves strictly by disk id (no name fallback).
  - Docs/tests updated to match the stricter Archil contract.

## 0.3.0

### Minor Changes

- 9193e8c: Refine Archil sandbox lookup semantics to be ID-only.

  - `create()` now requires an existing disk id in `metadata.diskId` and no longer provisions/deletes disks.
  - `getById()` now resolves disks strictly by disk ID.
  - Removed fallback behavior that treated `getById()` input as a disk name.
  - Updated docs and tests to reflect the stricter contract.

## 0.2.0

### Minor Changes

- a321f01: Add `@computesdk/archil` provider, which executes commands against an Archil
  disk via Archil's control-plane HTTP API.

  The provider maps ComputeSDK sandbox lifecycle to Archil disks:

  - `create()` provisions a new disk
  - `getById()` resolves by disk id (with name fallback)
  - `destroy()` deletes the disk

  Command execution (`runCommand`/`runCode`) and filesystem helpers are executed
  through Archil's disk `exec` endpoint.

### Patch Changes

- a321f01: Improve Archil provider runtime compatibility in integration environments.

  - Ensure `runCommand` sets a default `HOME` value when not present in exec environments.
  - Make `runCode` throw on syntax errors for Node/Python to match provider test-suite expectations.

- Updated dependencies [a321f01]
  - computesdk@2.6.0
  - @computesdk/provider@1.3.0
