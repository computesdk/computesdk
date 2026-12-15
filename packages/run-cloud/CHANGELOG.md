# @computesdk/run-cloud

## 1.0.38

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.37

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.36

### Patch Changes

- 6bbe60d: Declare the Run Cloud lifetime (5 minutes by default) and support `extendLifetime`, which restarts the lifetime window from now (up to 24 hours per call).
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.35

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.34

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.33

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.32

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.31

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.30

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.0.29

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.28

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.27

### Patch Changes

- 948e0ea: `getById` returns null for a sandbox the provider has already torn down but still answers lookups for: a Namespace instance with `destroyedAt` set (a box that failed during boot stays `ERROR`), a Run Cloud sandbox in `destroyed`/`interrupted`/`failed`, and a Promigence sandbox in `ended`.

## 1.0.26

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.25

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.0.24

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.0.23

### Patch Changes

- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.22

### Patch Changes

- d5931cf: Restore the Run Cloud provider and support an explicit `onTimeout: 'destroy'`
  policy for create and snapshot restore. Update the native SDK dependency so
  hard deadlines destroy the sandbox while default expiry remains resumable.

## 1.0.21

### Patch Changes

- a68c07a: Wait for a new sandbox to reach `running` before returning from `create`. Run Cloud can hand back sandboxes in `building_image`, and every subsequent operation failed with `4409: sandbox is building_image, not running`. Creates now poll `get()` until `running` (also for snapshot restores), destroying the sandbox on terminal states, timeout, or abort.

## 1.0.20

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.0.19

### Patch Changes

- 1904e82: Native pause/resume (`instance.pause()`/`resume()`, processes and `/tmp` survive) and declared snapshot capabilities (rootfs except tmpfs `/tmp`, no memory, source keeps running).
- 1904e82: Write files through Run Cloud's native chunked file API, stage commands too large for one exec frame as a script, and transparently resume idle-paused sandboxes before retrying exec and file operations.
- 1904e82: Stream `runCommand` output live: `onStdout`/`onStderr` now fire as the Run Cloud exec stream delivers bytes (served as native `streamCommand`) instead of once after the command exits.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.0.18

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.0.17

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.0.16

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.0.15

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.0.14

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.0.13

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.0.12

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.0.11

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 1.0.10

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 1.0.9

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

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

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 1.0.1

### Patch Changes

- 87b2324: Add the Run Cloud provider with Firecracker sandbox lifecycle, commands, filesystem operations, and snapshots.
- 87b2324: Open and close Run Cloud public port URLs through the `@run-cloud/sdk` tunnel API, releasing an expiring tunnel when it is refreshed so long-lived sandboxes stay within the active tunnel limits. Also give the ESM bundle a `createRequire` shim, since bundling the ESM-only SDK inlines `ws` and its CommonJS sources call `require`.
- 87b2324: Automatically attach an idempotency key to Run Cloud sandbox creates when the caller does not supply one.
