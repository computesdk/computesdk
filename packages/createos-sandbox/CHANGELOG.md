# @computesdk/createos-sandbox

## 0.1.49

### Patch Changes

- @computesdk/provider@2.1.43

## 0.1.48

### Patch Changes

- @computesdk/provider@2.1.42

## 0.1.47

### Patch Changes

- Updated dependencies [6bbe60d]
  - @computesdk/provider@2.1.41

## 0.1.46

### Patch Changes

- @computesdk/provider@2.1.40

## 0.1.45

### Patch Changes

- Updated dependencies [4319ef7]
  - @computesdk/provider@2.1.39

## 0.1.44

### Patch Changes

- @computesdk/provider@2.1.38

## 0.1.43

### Patch Changes

- @computesdk/provider@2.1.37

## 0.1.42

### Patch Changes

- @computesdk/provider@2.1.36

## 0.1.41

### Patch Changes

- @computesdk/provider@2.1.35

## 0.1.40

### Patch Changes

- @computesdk/provider@2.1.34

## 0.1.39

### Patch Changes

- @computesdk/provider@2.1.33

## 0.1.38

### Patch Changes

- @computesdk/provider@2.1.32

## 0.1.37

### Patch Changes

- 5b47639: Create reusable full snapshots and restore independent sandboxes from their snapshot IDs.
- 5b47639: Update `@nodeops-createos/sandbox` to 0.8.5 to use larger HTTP/2 receive windows for buffered responses.

## 0.1.36

### Patch Changes

- 06d4bab: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1176.0 -> 3.1178.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1176.0 -> 3.1178.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1176.0 -> 3.1178.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1176.0 -> 3.1178.0
  - @computesdk/boat: `@boatdev/sdk` ^1.13.0 -> ^1.13.2
  - @computesdk/createos-sandbox: `@nodeops-createos/sandbox` ^0.8.3 -> ^0.8.5
  - @computesdk/gravixlayer: `gravixlayer` ^0.1.54 -> ^0.1.55
  - @computesdk/r2: `@tigrisdata/storage` ^3.25.0 -> ^3.26.0
  - @computesdk/railway: `railway` ^3.17.0 -> ^3.19.1
  - @computesdk/render: `@renderinc/sdk` ^1.10.0 -> ^1.11.0
  - @computesdk/s3: `@tigrisdata/storage` ^3.25.0 -> ^3.26.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.588 -> 1.0.619
  - @computesdk/tigris: `@tigrisdata/storage` ^3.25.0 -> ^3.26.0

- Updated dependencies [b9a5708]
  - @computesdk/provider@2.1.31

## 0.1.35

### Patch Changes

- 2ff9301: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1078.0 -> 3.1176.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1078.0 -> 3.1176.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1078.0 -> 3.1176.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1078.0 -> 3.1176.0
  - @computesdk/aws: `@aws-sdk/types` 3.973.15 -> 3.975.1
  - @computesdk/beam: `@beamcloud/beam-js` ^1.0.22 -> ^1.1.6
  - @computesdk/blaxel: `@blaxel/core` ^0.3.21 -> ^0.3.41
  - @computesdk/boat: `@boatdev/sdk` ^1.9.9 -> ^1.13.0
  - @computesdk/browserbase: `@browserbasehq/sdk` ^2.0.0 -> ^2.29.0
  - @computesdk/browseruse: `browser-use-sdk` ^3.4.3 -> ^3.12.1
  - @computesdk/createos-sandbox: `@nodeops-createos/sandbox` ^0.8.1 -> ^0.8.3
  - @computesdk/freestyle: `freestyle` ^0.2.11 -> ^0.2.24
  - @computesdk/gravixlayer: `gravixlayer` ^0.1.51 -> ^0.1.54
  - @computesdk/isorun: `isorun` ^1.0.0 -> ^1.0.3
  - @computesdk/lightning: `@lightningai/sdk` ^2026.7.8 -> ^2026.11.20
  - @computesdk/miosa: `@miosa/sdk` ^3.7.14 -> ^3.9.0
  - @computesdk/modal: `modal` 0.11.0 -> 0.11.2
  - @computesdk/novita: `novita-sandbox` ^2.1.1 -> ^2.1.5
  - @computesdk/r2: `@tigrisdata/storage` ^3.6.0 -> ^3.25.0
  - @computesdk/railway: `railway` ^3.1.1 -> ^3.17.0
  - @computesdk/render: `@renderinc/sdk` ^1.8.0 -> ^1.10.0
  - @computesdk/s3: `@tigrisdata/storage` ^3.6.0 -> ^3.25.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.501 -> 1.0.588
  - @computesdk/tenki: `@luxorai/sandbox` ^1.5.2 -> ^1.5.3
  - @computesdk/tensorlake: `tensorlake` ^0.5.158 -> ^0.5.165
  - @computesdk/tigris: `@tigrisdata/storage` ^3.6.0 -> ^3.25.0
  - @computesdk/vercel: `@vercel/sandbox` ^4.0.0 -> ^4.1.0
  - @computesdk/provider@2.1.30

## 0.1.34

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - @computesdk/provider@2.1.29

## 0.1.33

### Patch Changes

- 5bc6201: Add standard `sizeClass` support: xs–xl map to the smallest listed CreateOS shape that meets each profile (with the platform's disk sizes); 2xl/3xl, `shape`/`cpus`/`memoryMb` conflicts and sized snapshot restores are refused before any API call.
- Updated dependencies [eaec2cd]
  - @computesdk/provider@2.1.28

## 0.1.32

### Patch Changes

- @computesdk/provider@2.1.27

## 0.1.31

### Patch Changes

- @computesdk/provider@2.1.26

## 0.1.30

### Patch Changes

- Updated dependencies [1fc7e73]
  - @computesdk/provider@2.1.25

## 0.1.29

### Patch Changes

- @computesdk/provider@2.1.24

## 0.1.28

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23

## 0.1.27

### Patch Changes

- 1904e82: `getUrl` enables ingress on demand: sandboxes are created with ingress off, so requesting a URL now turns it on instead of throwing "No ingress URL is available".
- 1904e82: Native `instance.pause()`/`resume()` (waiting for the pause to settle before resuming), with declared `pauseCapabilities` and `snapshot.capabilities`: pause and snapshots keep the whole rootfs and running processes, and `snapshot.create` leaves the source running.
- 1904e82: `snapshot.create` now returns a paused fork of the sandbox (its own id) and resumes the source, so snapshots survive the source being destroyed and can be restored many times.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22

## 0.1.26

### Patch Changes

- Updated dependencies [24803d6]
  - @computesdk/provider@2.1.21

## 0.1.25

### Patch Changes

- d4424cd: runCommand: capture output via guest files instead of streamed exec output. Provider exec transports can drop a contiguous chunk mid-stream (observed across all five providers during a CPU-bound quiet stretch) while still reporting success, silently corrupting captured stdout/stderr. Commands now redirect output to files inside the sandbox and the adapter reads them back with short-lived commands, verified against byte counts the command writes alongside. Microsandbox additionally records byte counts and re-reads through the alternate transport on a mismatch.

## 0.1.24

### Patch Changes

- Updated dependencies [2bd2e7d]
  - @computesdk/provider@2.1.20

## 0.1.23

### Patch Changes

- 7668bf8: namespace: send size_mb on runtime volume attaches — a fresh persistent volume with no size can't be provisioned and the instance is destroyed while waiting for readiness. createos: wait for mount_status=mounted after create/attachDisk (the in-VM agent mounts asynchronously); mount_error surfaces on failure.

## 0.1.22

### Patch Changes

- f062b5d: Restore native `volumes` passthrough in `create()`. The unified-volume surface made `options.volumes` mean `VolumeMount[]` on every provider, which silently mangled provider-native volume specs callers were already passing: entries without a `volume` key resolved `name`/`volumeId` to `undefined`, so e.g. blaxel's `{name, type, sizeMb, mountPath}` hit the wire as `{"mountPath":"/","type":"persistent"}` and failed validation (`Volume binding 'name' and 'mountPath' must be strings`). Modal's native `volumes` dict was dropped entirely.

  `volumes` is now treated as unified mounts only when it is a non-empty array where every entry carries `volume` (new `isUnifiedVolumeMounts` guard in `@computesdk/provider`). Anything else stays in provider options and reaches the provider untouched, restoring the pre-unified passthrough.

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.1.21

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.1.20

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.1.19

### Patch Changes

- a3de4ae: Volume soak fixes: `withVolumeSettle` retries volume delete while the provider reports it still attached (sandbox.destroy() returns before the control plane unmounts); daytona volume get/delete resolve by id or name (`volume.get` is name-keyed); miosa create defaults size_bytes to 1 GiB (missing field 422s); sandbox0 create sends the explicit s0fs/RWO request.
- 3d44808: Volume fixes round 3: namespace delete paginates the id→tag lookup and tolerates list outages (falls back to the given tag); createos forks destroy themselves when a post-fork volume attach fails instead of leaking a running sandbox.
- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.1.18

### Patch Changes

- d7d8efc: Volume surface review fixes: list() no longer swallows real provider failures (only the not-supported stub), delete() only targets the known owning provider, novita create-mounts resolve the volume name (not the native object), namespace delete resolves id→tag, and createos snapshot forks attach requested volumes post-fork.
- 1b639da: Add a unified persistent-volume surface: `CreateInstanceOptions.volumes` (create-time mounts), `compute.volume.create/get/list/delete` with multi-provider routing, and `instance.attachVolume`/`detachVolume` where the provider exposes runtime attach. Provider plumbing maps the unified `VolumeMount[]` onto each native wire shape (daytona `volumes[]`, e2b `volumeMounts`, modal `volumes` map, vercel `mounts`, namespace `volumes[]` with `persistency_kind`, northflank `volumesToAttach`, sandbox0 claim `mounts`, tenki `CreateOptions.volumes`, novita `volumeMounts`, createos `disks` attachments, plus volume managers for blaxel, declaw, beam, microsandbox, miosa).
- Updated dependencies [1b639da]
  - @computesdk/provider@2.1.15

## 0.1.17

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14

## 0.1.16

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - @computesdk/provider@2.1.13

## 0.1.15

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.1.14

### Patch Changes

- Updated dependencies [7240d21]
  - @computesdk/provider@2.1.11

## 0.1.13

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10

## 0.1.12

### Patch Changes

- @computesdk/provider@2.1.9

## 0.1.11

### Patch Changes

- ea5be06: Harden the relative `filesystem.*` path resolution: `remove(''|'.'|'./')` no longer collapses to the sandbox workdir (it is rejected before resolution instead of recursively deleting it), and a failed `pwd` workdir probe is evicted instead of being cached as `/` forever — the next filesystem operation probes again.

## 0.1.10

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8

## 0.1.9

### Patch Changes

- a5b4353: Accept relative paths in `sandbox.filesystem` operations. Providers whose native file APIs require absolute paths (Modal `filesystem.*`, createos `files.*`, Sail `fs.*`) previously rejected or misrouted relative paths; they are now resolved against the sandbox's exec working directory — probed once via `pwd` and cached — so `filesystem.writeFile('a.txt', ...)` and `runCommand('cat a.txt')` address the same file. Absolute paths skip the probe entirely; `.` segments and duplicate slashes are normalized, while `..` segments are left for the sandbox filesystem to resolve physically.

## 0.1.8

### Patch Changes

- @computesdk/provider@2.1.7

## 0.1.7

### Patch Changes

- @computesdk/provider@2.1.6

## 0.1.6

### Patch Changes

- b832bc8: Bump `@nodeops-createos/sandbox` to `^0.8.1` and track `latest` for `@opencomputer/sdk`.

## 0.1.5

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.1.4

### Patch Changes

- 45e4f80: Forward timeout to createos-sandbox exec requests

  The `runCommand` method now passes `options.timeout` as `timeoutMs` to the underlying `@nodeops-createos/sandbox` exec call. Previously the timeout was ignored and the SDK used a hardcoded 60s default, causing long-running commands (e.g. dax benchmark) to time out.

## 0.1.3

### Patch Changes

- Updated dependencies [f3fe311]
  - @computesdk/provider@2.1.4

## 0.1.2

### Patch Changes

- 6d47c0e: Fix and improve createos-sandbox provider (bump to @nodeops-createos/sandbox@0.7.1).

  - Performance improvement by reducing double calls.
  - Default `ingressEnabled` to `false` (was `true`) for both create and fork requests.
  - Default rootfs to `devbox:1` when no image/runtime/rootfs is specified.
  - Use direct HTTP DELETE for sandbox destroy instead of fetching the sandbox first.
  - Add new create options: `envs`, `name`.

## 0.1.1

### Patch Changes

- bdf7c2b: Add CreateOS provider — VM sandboxes via `@nodeops-createos/sandbox`. Maps `create`/`runCommand`/filesystem/`getInfo` and pause-as-snapshot with `fork` onto the ComputeSDK provider contract, plus a native-handle escape hatch (`getInstance`) for pause/resume/disks/bandwidth. Template builds use the native client directly (ComputeSDK's `Provider` type can't carry the createos `dockerfile` option type-safely).
