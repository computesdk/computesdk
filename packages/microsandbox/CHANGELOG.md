# @computesdk/microsandbox

## 0.1.49

### Patch Changes

- fb8ac5d: Use live disk snapshots on Microsandbox Cloud without stopping running persistent sandboxes.

  - Capture running persistent (`ephemeral: false`) cloud sandboxes directly without stop/restart, falling back to stop/restart only if an older cloud server rejects a running source.
  - Advertise `fork: true` in cloud snapshot capabilities.
  - computesdk@4.1.37
  - @computesdk/provider@2.1.43

## 0.1.48

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.1.47

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.1.46

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.1.45

### Patch Changes

- dbaa0d3: Upgrade `@computesdk/microsandbox` to `microsandbox@^0.8.5`.

  - Isolate provider instances so multiple API keys, cloud profiles, or mixed local/cloud providers work concurrently.
  - Add `computeType` (`performance` | `shared`), `requestTimeoutMs`, `home`, and `configPath` config options with backend validation.
  - Split local and cloud capabilities: local adds interactive processes, pause/resume, and live full-memory fork snapshots; cloud advertises disk-only snapshots.
  - Fix cloud volume creation via storage quotas, add volume labels and list limits, and make snapshot, volume, and file deletes idempotent.

## 0.1.44

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.1.43

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.1.42

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.1.41

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.1.40

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.1.39

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.1.38

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.1.37

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.1.36

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.1.35

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 0.1.34

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.1.33

### Patch Changes

- 95826a8: Add standard `sizeClass` resolvers: boat (`type` presets for md–2xl), northflank (`deploymentPlan` for xs–2xl), neevcloud and microsandbox (exact CPU/memory for every tier). hopx, kosa8 and lelantos take a `sizeTemplates` config with one template per size and report `unconfigured` for sizes without one.

## 0.1.32

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.1.31

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.1.30

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.1.29

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.1.28

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.1.27

### Patch Changes

- 8e11040: `CreateSnapshotOptions` gains an optional `scope: 'disk' | 'full'` hint (both the universal-instance and provider-factory surfaces).

  `snapshot.create` now tries a live full-scope capture first — `Snapshot.builder(name).fromSandbox(id).full().guestFlush('auto')` — so on backends that support it (SDK `scope: "full"` / checkpoint), the source keeps running and memory/process state is preserved. When the backend rejects live capture, it falls back to the previous disk-only stop/capture/restart path. Restores of `scope === "full"` snapshots request `cowMemory()` so the captured execution resumes.

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.1.26

### Patch Changes

- afd008f: A detached command that finishes between the status probe's exit-sentinel check and its liveness check is now reported as complete instead of failing with "detached command died before completing". The probe re-reads the exit sentinel after finding the worker gone.

## 0.1.25

### Patch Changes

- 1904e82: Use `MSB_API_KEY` (and `MSB_API_URL`) from the environment to select the cloud backend, and refuse to snapshot running ephemeral sandboxes instead of stopping them away.
- 1904e82: Stream large `writeFile`/`readFile` payloads so files of 1 MiB and up work on microsandbox cloud, where a single large fs call drops the channel.
- 1904e82: Upgrade to microsandbox 0.7: restore snapshots via `Sandbox.restore`, enable disk snapshots on the cloud backend, declare snapshot capabilities, and expose local pause/resume through `instance.pause()`/`resume()`.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.1.24

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.1.23

### Patch Changes

- d4424cd: runCommand: capture output via guest files instead of streamed exec output. Provider exec transports can drop a contiguous chunk mid-stream (observed across all five providers during a CPU-bound quiet stretch) while still reporting success, silently corrupting captured stdout/stderr. Commands now redirect output to files inside the sandbox and the adapter reads them back with short-lived commands, verified against byte counts the command writes alongside. Microsandbox additionally records byte counts and re-reads through the alternate transport on a mismatch.

## 0.1.22

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.1.21

### Patch Changes

- 3b0030c: Fail fast when a detached command never starts. The status probe now distinguishes "worker never wrote its pid sentinel" (exit 3) from "still running" (exit 1): the launch-drop retry treats a persistent exit 3 as not-launched and relaunches, and the poll loop errors after ~30s of consecutive exit 3s instead of spinning until the caller's timeout — or forever when none was set — for a worker the provider reaped before its first write or a launch that never ran. The worker's pid write is now an atomic noclobber claim so a relaunch racing a slow first worker can't run the command twice; the relaunch clears the claim only when the probe proved the previous worker dead.

## 0.1.20

### Patch Changes

- e3f821f: Run `runCommand` commands as detached workers (setsid + on-guest sentinel files) and poll status with short-lived execs. The cloud relay drops exec sessions around ~2 minutes, which killed any long-running command mid-flight; detached mode keeps every exec under the lifetime cap while preserving exit code, stdout/stderr, timeout (exit 124 + process-group kill), and a fast failure when the runtime reaps the worker.
- e3f821f: Retry `runCommand` once when the agent's exec stream ends without an exit event — a channel-level flake that was surfacing as a hard failure and dropping all captured output.

## 0.1.19

### Patch Changes

- d24737a: Retry `runCommand` once when the agent's exec stream ends without an exit event — a channel-level flake that was surfacing as a hard failure and dropping all captured output.

## 0.1.18

### Patch Changes

- f062b5d: Restore native `volumes` passthrough in `create()`. The unified-volume surface made `options.volumes` mean `VolumeMount[]` on every provider, which silently mangled provider-native volume specs callers were already passing: entries without a `volume` key resolved `name`/`volumeId` to `undefined`, so e.g. blaxel's `{name, type, sizeMb, mountPath}` hit the wire as `{"mountPath":"/","type":"persistent"}` and failed validation (`Volume binding 'name' and 'mountPath' must be strings`). Modal's native `volumes` dict was dropped entirely.

  `volumes` is now treated as unified mounts only when it is a non-empty array where every entry carries `volume` (new `isUnifiedVolumeMounts` guard in `@computesdk/provider`). Anything else stays in provider options and reaches the provider untouched, restoring the pre-unified passthrough.

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.1.17

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.1.16

### Patch Changes

- 4930f49: fix(volumes): soak-2 — settle-wrap attach + create-time mounts, daytona ready-wait, microsandbox named(), miosa computer-only error

  - factory: `attachVolume` and `create({volumes})` run inside `withVolumeSettle` — re-attaching a volume right after `destroy()` raced the provider's async unmount (blaxel "already attached", tenki `SYNC_PENDING`); the settle window absorbs it for every provider at once.
  - daytona: `volume.create` returns a ready handle and `volume.delete` waits out `pending_create` — both operations reject the transitional state.
  - microsandbox: mount via `named()` — the backend rejects the `ensure-exists` inline-create option on sandbox create.
  - miosa: `attachVolume`/`detachVolume` throw a clear "volumes attach to computers, not sandboxes" error when the record carries no `computer_id`, instead of POSTing an id that always 404s.

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.1.15

### Patch Changes

- a3de4ae: Volume soak fixes: `withVolumeSettle` retries volume delete while the provider reports it still attached (sandbox.destroy() returns before the control plane unmounts); daytona volume get/delete resolve by id or name (`volume.get` is name-keyed); miosa create defaults size_bytes to 1 GiB (missing field 422s); sandbox0 create sends the explicit s0fs/RWO request.
- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.1.14

### Patch Changes

- 9ea2fa0: Use `namedWith(name, "ensure-exists")` for unified volume mounts — a mount issued right after `Volume.create` raced the volume landing and crashed sandbox boot (verify-run SIGABRT).
- 1b639da: Add a unified persistent-volume surface: `CreateInstanceOptions.volumes` (create-time mounts), `compute.volume.create/get/list/delete` with multi-provider routing, and `instance.attachVolume`/`detachVolume` where the provider exposes runtime attach. Provider plumbing maps the unified `VolumeMount[]` onto each native wire shape (daytona `volumes[]`, e2b `volumeMounts`, modal `volumes` map, vercel `mounts`, namespace `volumes[]` with `persistency_kind`, northflank `volumesToAttach`, sandbox0 claim `mounts`, tenki `CreateOptions.volumes`, novita `volumeMounts`, createos `disks` attachments, plus volume managers for blaxel, declaw, beam, microsandbox, miosa).
- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.1.13

### Patch Changes

- 41cea92: Remove the named sandbox when `create` fails after the sandbox already exists
  (for example, a cloud sandbox that does not reach `running` before the SDK's
  readiness wait expires). These sandboxes were previously left behind because
  the caller never received an id to destroy. `destroy` now also stops sandboxes
  in any non-terminal state (`created`, `starting`, `paused`) before removing them.

## 0.1.12

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.1.11

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.1.10

### Patch Changes

- 16074f4: Serialize process-global provider credentials with a shared config gate

  Adds `createConfigGate` / `createConfigStamp` to `@computesdk/provider` and applies them to the adapters whose vendor SDKs hold credentials in module-global state: beam (`beamOpts` + singleton client), blaxel (`initialize()` mutates global settings), microsandbox (`setDefaultBackend`), and lightning (refactored from its local gate onto the shared one).

  Same-config operations still run concurrently. A different config waits for the active operations to drain, then installs itself once — so two API keys on one process can no longer clobber each other mid-request. Created and connected sandboxes are stamped with their config so instance operations (runCommand, filesystem, getUrl) re-enter the gate under their originating credentials.

  For `@computesdk/microsandbox` this replaces the one-backend-per-process pin that threw "Microsandbox supports one backend configuration per process": distinct explicit selections now serialize instead of failing.

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.1.9

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.1.8

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.1.7

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.1.6

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.1.5

### Patch Changes

- 4f2394e: Remove backend serialization for concurrent operations using one backend configuration per process, rejecting conflicting configurations before changing the SDK backend. Accept memoryMib and rootDiskMib in sandbox create options so requested resources are not silently replaced by defaults. Retry sandbox shutdown and deletion, and report failed cleanup of cancelled sandbox creation. Require Microsandbox SDK 0.6.18 or newer within the 0.6 release line. Default to ephemeral sandboxes with a 15-minute idle timeout; support explicit persistent and idle timeout overrides.

## 0.1.4

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.1.3

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.1.2

### Patch Changes

- 42a5158: Update microsandbox to 0.6.12 so the provider works on Linux systems with glibc 2.28 and newer.

## 0.1.1

### Patch Changes

- 183f0f1: Add a microsandbox provider with local and cloud backends, native command streaming, filesystem access, and local port and snapshot support.
