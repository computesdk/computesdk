# @computesdk/superserve

## 0.3.4

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.3.3

### Patch Changes

- dc98d11: Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.3.2

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.3.1

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.3.0

### Minor Changes

- 0c1d320: A timeout no longer becomes Superserve's auto-pause `timeoutSeconds`: in ComputeSDK a timeout ends a sandbox, and pausing is separate. Pass `timeoutSeconds` / `idleTimeoutSeconds` explicitly for Superserve's pause timers. `getById()` no longer resumes a paused sandbox; it returns it paused, and it wakes on `resume()` or its first command or file call.

## 0.2.39

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.2.38

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.2.37

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.2.36

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.2.35

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.2.34

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.2.33

### Patch Changes

- eeeb0f4: Declare documented US sandbox placement and accept native region selection for MIOSA, Railway, Sail and Uno. Discover regional account placement from the configured key, domain or endpoint where supported. Use E2B's configured deployment domain for sandbox, snapshot, template and volume operations.
- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.2.32

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.2.31

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.2.30

### Patch Changes

- aab16ea: Handle asynchronous Superserve volume deletion and apply the remaining deletion budget to native requests.

## 0.2.29

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 0.2.28

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- d429c66: Add persistent volume management and create-time or runtime mounts through Superserve SDK 0.13.0.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.2.27

### Patch Changes

- 5ba717c: Add a `sizeClass` resolver: `xs`–`2xl` boot per-size templates (`md` is the built-in `superserve/base`, the others `csdk-node22-<vcpus>cpu-<GiB>gb` team templates, overridable with `sizeTemplates`). `3xl` is `unsupported` (Superserve lists at most 16 vCPU / 64 GiB). Native `vcpu`/`memoryMib`/`diskMib` with `sizeClass` is a conflict; a missing size template fails with setup guidance.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.2.26

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.2.25

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.2.24

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.2.23

### Patch Changes

- 571b376: Bump @superserve/sdk from ^0.9.3 to ^0.12.0

## 0.2.22

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.2.21

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.2.20

### Patch Changes

- 1904e82: Native `instance.pause()`/`resume()` (memory and processes survive) and declared snapshot capabilities: memory+disk snapshots of the whole rootfs that leave the source running.
- 1904e82: Run the shared process conformance tests (`startProcess` stdin, kill, parallel starts, reattach) against Superserve.
- 1904e82: Implement `template.create` via Superserve's template builder (`from`, `vcpu`, `memoryMib`, `diskMib`, `steps`, `startCmd`, `readyCmd`), waiting until the build is ready; template metadata now includes `diskMib` and build `errorMessage`.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.2.19

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.2.18

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.2.17

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.2.16

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.2.15

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.2.14

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.2.13

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.2.12

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.2.11

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.2.10

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.2.9

### Patch Changes

- 0ba7fbf: Update `@superserve/sdk` to ^0.9.3. `getUrl` returns a preview URL for the port, snapshots can be created, listed and deleted and sandboxes can boot from one via `snapshotId`, and `onStdout`/`onStderr` stream output while a command runs.
- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.2.8

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.2.7

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.2.6

### Patch Changes

- 1f0a8f4: Resolve relative `filesystem.*` paths to an absolute workdir before calling the provider's filesystem API (which requires absolute paths). Relative paths now resolve against the sandbox's exec cwd — falling back to `$HOME` on Tensorlake when the cwd isn't writable — matching what `runCommand` execs see. `.` and duplicate slashes normalize; `..` is preserved for physical resolution.

## 0.2.5

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.2.4

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.2.3

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.2.2

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.2.1

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.2.0

### Minor Changes

- 3fb1171: Add the initial Superserve provider package. Superserve provides sandbox infrastructure to run code in isolated cloud environments powered by Firecracker MicroVMs. Wraps `@superserve/sdk` to expose sandbox lifecycle (create, connect, list, destroy), command execution, filesystem operations, and template listing through the standard ComputeSDK provider interface.
