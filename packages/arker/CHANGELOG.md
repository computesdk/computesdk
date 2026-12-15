# @computesdk/arker

## 0.1.44

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.1.43

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.1.42

### Patch Changes

- 6bbe60d: Add `extendLifetime(ms)`, which moves a sandbox's deletion rule to `ms` from now, and declare that a sandbox without a `timeout` lives until it is destroyed.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.1.41

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.1.40

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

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

- 9447e7f: Destroying a sandbox right after its first command no longer sends the keep-awake hold's requests to the deleted VM, which Arker answered 404.
- c8317cd: `runCommand` gives commands a stdout that is not a terminal, as other providers do, so tools that check for one (`[ -t 1 ]`, isatty) print plain output instead of ANSI colours and progress bars. A `cd` or `export` still carries into the next command, and `exit` or a `set -e` failure now ends only the command that ran it, keeping its output.
- cbdafd2: A sandbox created with a `timeout` is deleted once that time has passed, as other providers end theirs, instead of being left paused. Snapshots no longer inherit the lifetime of the sandbox they were taken from. A sandbox created without a `timeout`, with `timeout: 0`, or with one longer than Arker's 30-day maximum lives until it is destroyed, as before.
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

- 402a87c: Commands that run at the same time on an Arker sandbox now run concurrently instead of one after another: a command that starts while another is still running gets an Arker session of its own. Commands run one after another still share one shell, so a `cd` carries into the next.
- 402a87c: `create({ image })` boots the given OCI image from a public registry instead of ignoring it, and Arker gets volumes: `volume.create/get/list/delete` on Arker filesystems, create-time `volumes`, and `attachVolume`/`detachVolume` on a running sandbox.
- 402a87c: Keep an Arker sandbox running between commands, as other providers do, so background processes keep running: for its `timeout` (5 minutes when unset, no limit at `0`) or until it is destroyed. The sandbox is billed as running while it is held, and then pauses between commands again; `getInfo().timeout` reports the window instead of `0`. `keepAwake: false` keeps the previous behaviour.
- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.1.29

### Patch Changes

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

- e6d322d: Use native file transfer instead of payload-bearing shell commands to avoid persistent-shell memory growth on large writes. Resolve relative read and write paths against the guest working directory so both use native sync first, preserving UTF-8 BOMs. Fall back to the documented chunk sync API when streaming writes are unavailable, and reject malformed or incomplete chunked reads.

## 0.1.22

### Patch Changes

- c9718e9: Support standard `sizeClass` sizes. Arker sizes each fork with `resources.vcpu`/`resources.memory_mib`; unpinned creates fork the smallest `ubuntu-coding` golden that fits the shape, and shapes outside a known golden's bounds fail with `InstanceSizeError`.

## 0.1.21

### Patch Changes

- 1904e82: Add native `pause()`/`resume()` (a schedule `suspend` rule; the next run resumes the VM with its memory, processes and in-flight runs), and declare `snapshot.capabilities` (warm fork of the whole rootfs with running processes; the source keeps running). The pause/resume and snapshot conformance tests now run live.
- 1904e82: Run the shared streaming and process conformance tests against Arker (served by the shell process tier).
- 1904e82: Add snapshots (warm forks of a running VM, restored via `snapshotId`), public per-port `getUrl` through an inbound policy rule, native file reads over the sync API, chunked file writes, and apply `env` to every part of a compound command.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.1.20

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.1.19

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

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

- cbeb015: Update to `@arker-ai/sdk` ^1.2.4 and adapt to its 1.x interface.

  The 1.x SDK changed three things this provider relied on:

  - **`provider` and `region` must now be supplied together.** The provider previously passed only `region`, defaulting to the combined string `aws-us-east-1`, which throws under 1.x. Provider and region are now resolved separately (config → `ARKER_PROVIDER` / `ARKER_REGION` → `aws` / `us-east-1`), and a combined `"<provider>-<region>"` region is split automatically so existing callers keep working unchanged.
  - **`fork(name, options)` was removed** in favour of a single options object keyed by the wire schema, so forks now pass `source_vm_name` / `source_vm_id`. These fields are only accepted from 1.2.4, which is why the floor is ^1.2.4 and not ^1.2.3.
  - **`run()` selects its result type from `time_to_background`.** The provider was passing a `background: false` flag the SDK does not define, which missed the typed overloads and returned the `CompletedRunResult | BackgroundRunResult` union. Leaving `time_to_background` unset selects the synchronous overload, where the SDK polls the run to completion itself and resolves `CompletedRunResult`.

  Adds an optional `provider` config field (env: `ARKER_PROVIDER`).

## 0.1.3

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.1.2

### Patch Changes

- d14a9d7: Drop custom output decoding and background-run polling now handled by the Arker SDK; require @arker-ai/sdk ^0.9.0 and add a `platforms` option.

## 0.1.1

### Patch Changes

- ce3fde7: Add Arker provider — sandboxed VMs with persistent filesystems, forked from golden images.
