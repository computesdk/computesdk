# @computesdk/buddy

## 1.0.43

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.42

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.41

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.40

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.39

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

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

- 04d3aec: Run shell commands longer than Buddy's 16 KB exec limit. A longer command, counting its `cwd` and `env` wrapping, is written to a script file and run as `bash <file>`; shorter commands and non-shell runtimes are unchanged.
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

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.0.30

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.0.29

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.28

### Patch Changes

- 961ec47: Add a `sizeClass` resolver: `xs` and `sm` map to the `1x2` resources preset, `md`, `lg` and `xl` to `2x4`, `4x8` and `8x16` (fixed 50 GB disk); `2xl` and `3xl` are unsupported.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.0.27

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.0.26

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.0.25

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.0.24

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.0.23

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.0.22

### Patch Changes

- e6d322d: Make directory creation idempotent only for verified existing directories, preserve parent-directory errors when writing files, and resolve symlinks before native downloads so reads return the target contents before and after snapshots.

## 1.0.21

### Patch Changes

- 1904e82: Sandboxes expose `pause()`/`resume()`, which stop the sandbox and start the same one again with its disk kept (except `/tmp`, cleared on boot; processes are not kept). `buddy.sandbox.pause` declares `{ memory: false }` and `buddy.snapshot.capabilities` declares root-filesystem snapshots that leave the source running. `getInstance().stop()`/`start()` keep working.
- 1904e82: Expose `stop()` and `start()` on the sandbox handle returned by `getInstance()`, so a Buddy sandbox can be stopped and started again under the same id with its disk preserved.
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

- 3c04273: Run timed, streaming and background commands through Buddy's `execs` resource (`@buddy-works/sandbox-sdk` 0.3.0), which replaces the removed `commands` endpoints. The execs log does not separate stdout from stderr, so that output now arrives on `stdout` / `onStdout` only. Buddy's concurrency limit (HTTP 409) surfaces as an error that says what to do.

## 1.0.17

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.0.16

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.0.15

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.0.14

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.0.13

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.0.12

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 1.0.11

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 1.0.10

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 1.0.9

### Patch Changes

- db6fb25: Run foreground `runCommand` calls through Buddy's synchronous `exec` endpoint: one request returns stdout, stderr and the exit code, instead of submit + log stream + status poll. Calls with `onStdout`/`onStderr`, `background: true` or a `timeout` keep using the `commands` resource and its log stream. Sandboxes still booting answer `exec` with 400 "Sandbox must be running"; the provider retries that like the other boot races.

## 1.0.8

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 1.0.7

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 1.0.6

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 1.0.5

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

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

- 9725ad3: Update `@buddy-works/sandbox-sdk` to 0.1.9 and sharpen the package description.

## 1.0.1

### Patch Changes

- d5fe811: Add the Buddy provider: Ubuntu sandboxes served from Buddy's pre-warmed pool, with streamed command output, native filesystem endpoints, public tunnels via `getUrl`, and snapshots doubling as templates. Built on `@buddy-works/sandbox-sdk`.
