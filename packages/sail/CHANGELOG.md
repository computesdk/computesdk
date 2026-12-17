# @computesdk/sail

## 1.0.44

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.43

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.42

### Patch Changes

- 6bbe60d: Declare that a Sailbox has no lifetime limit unless a create `timeout` sets one.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.41

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.40

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.39

### Patch Changes

- fc35ecd: Disable automatic sleep for newly created and checkpoint-restored Sail sandboxes so idle gaps do not introduce implicit wake-up latency. Explicit pause/resume and configured maximum lifetimes remain available.

## 1.0.38

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.37

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.36

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.35

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.0.34

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.33

### Patch Changes

- eeeb0f4: Declare documented US sandbox placement and accept native region selection for MIOSA, Railway, Sail and Uno. Discover regional account placement from the configured key, domain or endpoint where supported. Use E2B's configured deployment domain for sandbox, snapshot, template and volume operations.
- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.32

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.31

### Patch Changes

- 23bf8a9: Add an optional `region` to the Sail provider config. New Sailboxes are created in that Sail region, such as `sail({ region: 'us-east' })`, so a client can pick the region closest to it. When omitted, Sail uses its default region as before. Snapshot restores are unchanged.

## 1.0.30

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.0.29

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.0.28

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- ec5262a: Default Sail sandboxes to the AMD64 Devbox and request AMD64 for per-create OCI image imports. Custom Sail images and snapshot restores continue to use Sail's architecture validation.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.27

### Patch Changes

- 87d5968: Map every standard size to Sailbox `vcpuCount` and memory limits (memory is at least 16 GiB, Sail's minimum, so `xs` is 1 vCPU / 16 GiB), and forward a native `vcpuCount` create option.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.0.26

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.0.25

### Patch Changes

- b185abb: Update the Sail SDK to 0.18.2 and expose OCI image creates, environment variables,
  hard lifetimes, and persistent volume lifecycle/mounts. Stop forcing the legacy
  small size: creates inherit image resource limits (8 vCPUs by default) unless
  `size` or `memoryGib` is explicitly supplied. Existing explicit sizing remains
  supported.
- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.0.24

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.0.23

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.0.22

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.0.21

### Patch Changes

- 1904e82: Expose Sail checkpoints as snapshots: `snapshot.create` checkpoints a Sailbox, `sandbox.create({ snapshotId })` starts a new Sailbox from it, and `snapshot.list`/`delete` use Sail's checkpoint API.
- 1904e82: Native pause/resume through `instance.pause()`/`resume()` (in memory: files and processes survive), and declared checkpoint snapshot capabilities (whole rootfs plus memory, source keeps running).
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.0.20

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.0.19

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.0.18

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.0.17

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.0.16

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.0.15

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.0.14

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.0.13

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 1.0.12

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 1.0.11

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 1.0.10

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 1.0.9

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 1.0.8

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 1.0.7

### Patch Changes

- ea5be06: Harden the relative `filesystem.*` path resolution: `remove(''|'.'|'./')` no longer collapses to the sandbox workdir (it is rejected before resolution instead of recursively deleting it), and a failed `pwd` workdir probe is evicted instead of being cached as `/` forever — the next filesystem operation probes again.

## 1.0.6

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 1.0.5

### Patch Changes

- a5b4353: Accept relative paths in `sandbox.filesystem` operations. Providers whose native file APIs require absolute paths (Modal `filesystem.*`, createos `files.*`, Sail `fs.*`) previously rejected or misrouted relative paths; they are now resolved against the sandbox's exec working directory — probed once via `pwd` and cached — so `filesystem.writeFile('a.txt', ...)` and `runCommand('cat a.txt')` address the same file. Absolute paths skip the probe entirely; `.` segments and duplicate slashes are normalized, while `..` segments are left for the sandbox filesystem to resolve physically.

## 1.0.4

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 1.0.3

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 1.0.2

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 1.0.1

### Patch Changes

- a2986a2: Add the Sail sandbox provider with lifecycle, command execution, native filesystem, ingress URL, resource sizing, and cancellation support.

## 1.0.0

### Patch Changes

- Initial Sail provider for ComputeSDK.
