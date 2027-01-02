# @computesdk/provider

## 2.1.58

### Patch Changes

- Updated dependencies [d2562b8]
  - computesdk@4.2.11

## 2.1.57

### Patch Changes

- 37831bf: Windows sandboxes: `os: 'windows'` is a standard OS. AWS EC2 boots it from a Windows Server AMI and runs commands through SSM `AWS-RunPowerShellScript`; Namespace boots bare Windows Server machines on amd64 (`shape.os: "windows"`). Windows instances run PowerShell, with a PowerShell filesystem fallback (`PowerShellFileSystem`) and the new `InstanceMethods.shell` hook. The CLI takes `--os windows`.
- Updated dependencies [11fef54]
- Updated dependencies [37831bf]
  - computesdk@4.2.10

## 2.1.56

### Patch Changes

- Updated dependencies [24ff1e6]
  - computesdk@4.2.9

## 2.1.55

### Patch Changes

- 2244ef3: Add three instance declarations to `defineProvider`, exposed on `provider.sandbox`: `concurrentCommands: true` (overlapping `runCommand` calls run at the same time), `ociImages: true` (create's `image` boots any public OCI image) and `docker` (`DockerCapabilities`: the create options that boot an instance with a running Docker daemon). Declaring none means the provider lacks it. The conformance suite checks each declared one live: two overlapping commands start together, `alpine:3.20` boots through `image`, and the declared Docker create runs a container.
- Updated dependencies [2244ef3]
- Updated dependencies [2244ef3]
- Updated dependencies [2244ef3]
  - computesdk@4.2.8

## 2.1.54

### Patch Changes

- Updated dependencies [b78ab4f]
  - computesdk@4.2.7

## 2.1.53

### Patch Changes

- Updated dependencies [93b483c]
  - computesdk@4.2.6

## 2.1.52

### Patch Changes

- 2986d38: Platform sandboxes no longer fail silently in benchmarks:

  - A command killed at its `timeout` has `timedOut: true` on its result. It still exits 124, but a command that exits 124 on its own no longer looks the same. The shell and streamed-process helpers that adapters share set it too. A platform command with a timeout over 790 s that is killed at it now exits 124 as well, instead of 128.
  - A result whose output was cut to its last 1 MiB has `truncated: true` and the full `stdoutBytes`/`stderrBytes`, and the SDK logs a warning.
  - `instances.list()` includes paused sandboxes, which are still billed for storage. `getInfo()` reports a paused sandbox as `stopped` (it used to say `running`), with `metadata.platformStatus: 'paused'` and `metadata.pausedAt`. Metadata also carries the `region` and the `requestedImage`.

- Updated dependencies [2986d38]
  - computesdk@4.2.5

## 2.1.51

### Patch Changes

- ebfa1a0: Add the standard `os` create option (`linux` or `macos`) and the `provider.os` declaration. Adapters boot Linux unless they declare otherwise; Tuist declares Linux and macOS (`os: 'macos'` sets `platform: 'darwin'`) and Offstage declares macOS only. The OS is resolved before the size, `compute` skips providers that cannot boot it, and the hosted platform forwards it. Tuist and Offstage gain `./metadata` entry points; Tuist now declares `getExpiresAt` and its command limit, without which it could not be constructed. The CLI takes `--os` on `create`, `run` and `route`, and `sandboxes settings set --os` sets the org's Sandboxes OS rule (what a create that names no OS boots), which `sandboxes settings` shows.
- Updated dependencies [ebfa1a0]
  - computesdk@4.2.4

## 2.1.50

### Patch Changes

- 67caf06: GPU sizes now cover every GPU memory amount in the model table: `gpu-32`, `gpu-40`, `gpu-96`, `gpu-192` and `gpu-288` join the existing sizes, so a size picks the RTX 5090, A100 40 GB, RTX PRO 6000 or B300 instead of skipping to a bigger card. Modal refuses `gpuClass` with `runtime: 'vm'` before create, since VM Sandboxes are CPU-only. A GPU patch no longer reports a conflict for the same nested value written with its keys in another order.
- Updated dependencies [67caf06]
  - computesdk@4.2.3

## 2.1.49

### Patch Changes

- 93c4a41: Add standard GPU requests: `gpuClass` takes a GPU size (`gpu-16` to `gpu-180`, the least GPU memory per GPU) or exact models, a count of 1, 2, 4 or 8, and `spot` (off by default). Adapters declare their GPUs with a `gpus` resolver (`provider.gpus.list()` / `resolve()`), and a create records what it booted as `instance.gpuPlacement`. Modal declares its GPU Sandboxes (all preemptible, so spot-only); Daytona v0 declares on-demand and spot GPUs.
- Updated dependencies [93c4a41]
  - computesdk@4.2.2

## 2.1.48

### Patch Changes

- Updated dependencies [24f2d0e]
  - computesdk@4.2.1

## 2.1.47

### Patch Changes

- Updated dependencies [1d795be]
  - computesdk@4.2.0

## 2.1.46

### Patch Changes

- c742c3c: `extendLifetime(ms)` now moves an instance's deadline `ms` later on every adapter: a sandbox due at 3pm, extended by 1h, is due at 4pm. Before, some adapters set the deadline to now + ms (which could shorten it) and others only lengthened it to now + ms.

  - New `instance.getExpiresAt()`: the current deadline, read fresh from the provider (`null` when there is none). Every adapter with `extendLifetime` has it, and the factory refuses one without it, so a caller can bring a deadline to a target by extending `target - getExpiresAt()`.
  - Adapters read the current deadline fresh at extend time and never add a deadline to a sandbox that has none. beam, isorun, run-cloud and sandbox0 can't report or move their deadline by an amount, so they no longer offer `extendLifetime`.
  - The platform provider adds to the sandbox's current timeout, so paused time no longer inflates an extension, and gains `pause()`/`resume()` and the `requirePause` create option.
  - Adapters with plan-dependent limits take an optional `lifetimePlan` config; with it, `minLifetimeMs` is checked against that plan's limit instead of the lowest one. New core helpers `lifetimeForPlan` and `extendFromNowMs`.
  - CLI: `sandboxes extend --for` adds to the timeout; `--timeout-ms` is validated (and accepts `2h`) and must cover `--min-lifetime`.
  - Removed unused `extensionBasis`, the never-thrown `exceeds` error code and `lifetimeCeilingMs`.

- Updated dependencies [c742c3c]
  - computesdk@4.1.40

## 2.1.45

### Patch Changes

- 8f589e5: Lifetime metadata is information only. `lifetime.maxMs` is the provider's known maximum timeout: the longest time a sandbox can run before the provider ends it. For plan-dependent limits, `maxMs` is the lowest plan, and every plan is listed in `maxMsByPlan`. `unbounded` means the provider documents no maximum timeout. `unknown` means no maximum is documented. Idle stops, spend caps, credit pools, and spot interruption are not part of this value.

  The SDK no longer refuses or shortens a timeout or extension because of its length. Adapters send the requested value to the provider, which accepts or rejects it. Core checks only invalid or non-positive values and an explicit `minLifetimeMs`. The adapters that clamped or refused long timeouts now pass them through. The idle-timer and default-timeout overrides are removed from Daytona and E2B. Heaven is `unknown`, because the service shuts down on December 24, 2026. Instabox declares the Free plan's 2-hour maximum run.

- 70490b6: Declare how long one foreground command can run on each sandbox provider (`sandbox.commandLimit` / `instances.commandLimit`), alongside the lifetime declaration.

  - New `DeclaredCommandLimit` type: `maxMs` when a vendor limit, SDK or HTTP timeout, or adapter constant caps a command even with a longer `timeout`; `unbounded` when the vendor states no limit or the adapter is self-hosted; `routed` for the platform provider; otherwise `unknown`. `defaultMs` records where an untimed command is stopped.
  - Declaration only: no adapter changes how commands run. Each value cites its source next to the declaration, and the offline conformance suite checks every adapter declares exactly one kind.
  - `docs/reference/sandbox-lifetimes.md` gains a "One command" column.

- ff04748: Declare each sandbox provider's lifetime so the router can place minimum-lifetime requests ("needs 72h") only where they fit.

  - Every adapter declares `lifetime`: `maxMs` when the vendor documents a hard maximum, `unbounded` when the vendor states a sandbox runs until deleted (or it is self-hosted), otherwise `unknown`. Unknown providers never satisfy `minLifetimeMs`.
  - Core checks `timeout`, `minLifetimeMs` and `extendLifetime(ms)` against the declaration before calling the adapter (`InstanceLifetimeError`). New `minLifetimeMs` create option; `lifetime.routed` for the platform provider. Adds `lifetimeSeconds` / `lifetimeMinutes` helpers and offline conformance tests for the declaration.
  - Adapters map `timeout` to the vendor's absolute lifetime field on every create path, and expose real `extendLifetime` and pause/resume where the vendor has them.
  - `timeout` means the sandbox lifetime on every adapter. Adapters that used it as an idle timer or operation deadline now take those under their own config fields (Pethost `idleTimeout`, OpenComputer `idleTimeout`, Quilt `operationTimeoutMs`, Buddy `idleTimeout`, with `timeout` kept as a deprecated alias).
  - `getInfo().timeout` reports the configured lifetime, or 0, instead of made-up constants.
  - `docs/reference/sandbox-lifetimes.md` is generated by `pnpm lifetimes:table`.

- Updated dependencies [8f589e5]
- Updated dependencies [70490b6]
- Updated dependencies [ff04748]
  - computesdk@4.1.39

## 2.1.44

### Patch Changes

- Updated dependencies [34e2008]
  - computesdk@4.1.38

## 2.1.43

### Patch Changes

- Updated dependencies [4d95bcb]
  - @computesdk/cmd@0.4.3
  - computesdk@4.1.37
  - daemond@0.1.12

## 2.1.42

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - daemond@0.1.12

## 2.1.41

### Patch Changes

- 6bbe60d: `LifetimeCapabilities` gains `unbounded: true` for a provider that never ends an instance on its own. A missing `maxMs` alone now means the limit is unknown, not unlimited. `maxMs` is the longest an instance can stay running, extensions included; an idle timer or an expiry that pauses the instance doesn't count. A provider that declares both `maxMs` and `unbounded` fails when it is defined. The `extendLifetime` docs now say that the deadline becomes `ms` from now, and that a vendor that can only add time adds what that takes.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - daemond@0.1.12

## 2.1.40

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - daemond@0.1.12

## 2.1.39

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - daemond@0.1.12

## 2.1.38

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - daemond@0.1.12

## 2.1.37

### Patch Changes

- Updated dependencies [11dc99b]
  - daemond@0.1.12
  - computesdk@4.1.31

## 2.1.36

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - daemond@0.1.11

## 2.1.35

### Patch Changes

- Updated dependencies [1458aba]
- Updated dependencies [1de7f3a]
- Updated dependencies [d7ebe84]
  - computesdk@4.1.29
  - daemond@0.1.11

## 2.1.34

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - daemond@0.1.10

## 2.1.33

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - daemond@0.1.10

## 2.1.32

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - daemond@0.1.10

## 2.1.31

### Patch Changes

- b9a5708: Add standard US regions (`us`, `us-east`, `us-central`, `us-south`, `us-west`) as an opt-in `regionClass` create option (one area or an ordered list; a preference unless `regionMode: 'only'`), with `provider.regions` placement declarations for Vercel, Blaxel, Modal, Daytona, Agent37, Archil, E2B and Styne. The hosted platform provider forwards `regionClass` and `regionMode`.
- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - daemond@0.1.10

## 2.1.30

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - daemond@0.1.10

## 2.1.29

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - @computesdk/cmd@0.4.2
  - computesdk@4.1.23
  - daemond@0.1.10

## 2.1.28

### Patch Changes

- eaec2cd: Add the `3xl` standard size (32 vCPU / 64 GiB). Size mappings can now record the provider's listed shape in `resolved` (including `diskMiB`). vCPU picks the size: a shape needs at least the size's vCPU and fewer than the next size's. Memory is a floor with a 10% tolerance (`INSTANCE_SIZE_MEMORY_TOLERANCE`): extra RAM is allowed, and RAM below the size needs `belowStandard` with the provider limit and is recorded as `memoryShortfallMiB`. Archil `3xl` is now supported (32 vCPU / 64 GiB); Namespace maps `xs` to its 1x2 minimum shape and `3xl` to 32x64.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - daemond@0.1.9

## 2.1.27

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - daemond@0.1.9

## 2.1.26

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - daemond@0.1.9

## 2.1.25

### Patch Changes

- 1fc7e73: Bundle the ComputeSDK router in computesdk and use it by default for the compute.instances singleton. Include saved CLI login resolution, retain explicit provider routing, and share the provider/runtime and platform exports with the compatibility packages.
- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - daemond@0.1.9

## 2.1.24

### Patch Changes

- Updated dependencies [1fb3804]
  - daemond@0.1.9
  - computesdk@4.1.18

## 2.1.23

### Patch Changes

- 8e11040: `CreateSnapshotOptions` gains an optional `scope: 'disk' | 'full'` hint (both the universal-instance and provider-factory surfaces).

  `snapshot.create` now tries a live full-scope capture first — `Snapshot.builder(name).fromSandbox(id).full().guestFlush('auto')` — so on backends that support it (SDK `scope: "full"` / checkpoint), the source keeps running and memory/process state is preserved. When the backend rejects live capture, it falls back to the previous disk-only stop/capture/restart path. Restores of `scope === "full"` snapshots request `cowMemory()` so the captured execution resumes.

- Updated dependencies [8e11040]
  - computesdk@4.1.17
  - daemond@0.1.8

## 2.1.22

### Patch Changes

- 1904e82: `getById` only reattaches egress info when the provider has a native filesystem, so providers on the shell filesystem fallback don't run commands on every lookup.
- 1904e82: Providers without native filesystem methods now get a working `sandbox.filesystem` built on `runCommand` (base64 over POSIX `sh`) instead of one that throws "not supported".
- 1904e82: Shell process tier: lock log appends with a noclobber file create instead of `mkdir`, which is not atomic under uutils coreutils (Ubuntu 26.04 images).
- 1904e82: Snapshot capabilities can say what happens to the source (`kept`, `stopped`, `destroyed`), which paths a restore leaves out, whether one snapshot forks into many instances, and whether it needs `snapshot.waitUntilReady()` before restoring. Providers can declare a lifetime (`provider.sandbox.lifetime`) and expose `instance.extendLifetime()`. The conformance suite runs the pause and snapshot tests whenever a provider declares them, and its pause test keeps its probe process alive with `startProcess`.
- 1904e82: Add optional `instance.pause()`/`resume()` (providers implement `pause`/`resume` and declare `pauseCapabilities`, surfaced as `provider.sandbox.pause`) and `snapshot.capabilities` describing what a snapshot keeps (`scope`, `path`, `memory`, `destroysSource`, `createOptions`). The conformance suite gains opt-in `supportsPauseResume` and `supportsSnapshots` tests.
- 4924af5: Background processes and streaming `runCommand` now default to a POSIX-shell process tier built on the provider's plain `runCommand` (no Node, daemon or download; works on Alpine/busybox). Order: provider-native `streamCommand`/`startProcess` hooks, then the shell tier, then daemond only with `processRuntime: 'daemond'`. Adds the `startProcess` provider hook, `instance.processRuntime`, `instance.attachProcess(jobId)`, and process-runtime coverage in the test-utils conformance suite.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - computesdk@4.1.16
  - daemond@0.1.8

## 2.1.21

### Patch Changes

- 24803d6: Add additive standard CPU/RAM sizeClass requests, immutable pure provider capability resolution and request metadata, with typed pre-create failures instead of silently ignored or default-sized requests. Initially map sm/md/lg/xl for Namespace Linux amd64 and new Archil persistent VMs; preserve every legacy create path without sizeClass. Other mappings remain explicitly unknown; no builds, live availability checks, or consumer migrations are performed.
- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - daemond@0.1.8

## 2.1.20

### Patch Changes

- 2bd2e7d: Add `saveDownloads` to `CreateBrowserSessionOptions` and forward it to Hyperbrowser's create-session params. Previously the option was silently dropped by `mapSessionOptions`, so sessions were always created with downloads disabled and the session downloads API reported `not_enabled`.
- Updated dependencies [0a54571]
  - computesdk@4.1.14
  - daemond@0.1.8

## 2.1.19

### Patch Changes

- f062b5d: Restore native `volumes` passthrough in `create()`. The unified-volume surface made `options.volumes` mean `VolumeMount[]` on every provider, which silently mangled provider-native volume specs callers were already passing: entries without a `volume` key resolved `name`/`volumeId` to `undefined`, so e.g. blaxel's `{name, type, sizeMb, mountPath}` hit the wire as `{"mountPath":"/","type":"persistent"}` and failed validation (`Volume binding 'name' and 'mountPath' must be strings`). Modal's native `volumes` dict was dropped entirely.

  `volumes` is now treated as unified mounts only when it is a non-empty array where every entry carries `volume` (new `isUnifiedVolumeMounts` guard in `@computesdk/provider`). Anything else stays in provider options and reaches the provider untouched, restoring the pre-unified passthrough.

  - daemond@0.1.8

## 2.1.18

### Patch Changes

- ce95b5c: Implement `volume.delete` for beam via the gateway's transcoded DeleteVolume route (`POST /api/v1/gateway/volumes/{name}/delete`), and normalize beam `Volume.id` to the name — every beam volume op is name-keyed. Widen the attach-side settle deadline to 180s: provider attach-consistency windows run ~120s, leaving ~0 margin at the 120s default.
  - daemond@0.1.8

## 2.1.17

### Patch Changes

- 4930f49: fix(volumes): soak-2 — settle-wrap attach + create-time mounts, daytona ready-wait, microsandbox named(), miosa computer-only error

  - factory: `attachVolume` and `create({volumes})` run inside `withVolumeSettle` — re-attaching a volume right after `destroy()` raced the provider's async unmount (blaxel "already attached", tenki `SYNC_PENDING`); the settle window absorbs it for every provider at once.
  - daytona: `volume.create` returns a ready handle and `volume.delete` waits out `pending_create` — both operations reject the transitional state.
  - microsandbox: mount via `named()` — the backend rejects the `ensure-exists` inline-create option on sandbox create.
  - miosa: `attachVolume`/`detachVolume` throw a clear "volumes attach to computers, not sandboxes" error when the record carries no `computer_id`, instead of POSTing an id that always 404s.
  - daemond@0.1.8

## 2.1.16

### Patch Changes

- cbabd5a: Export `errorText` from `@computesdk/provider` and use it in daytona's `resolveDaytonaVolume` — object-shaped errors like `{status: 404}` now match the not-found check instead of rethrowing, so id lookups still fall back to the list scan.
- a3de4ae: Volume soak fixes: `withVolumeSettle` retries volume delete while the provider reports it still attached (sandbox.destroy() returns before the control plane unmounts); daytona volume get/delete resolve by id or name (`volume.get` is name-keyed); miosa create defaults size_bytes to 1 GiB (missing field 422s); sandbox0 create sends the explicit s0fs/RWO request.
- 2c5eb0c: Volume review fixes: `withVolumeSettle` reads attachment errors off plain API error objects (providers throw `{error: "..."}` as often as Errors, which stringified to `[object Object]` and skipped the settle retry); daytona `resolveDaytonaVolume` only falls back to an id scan on a real not-found — other `volume.get` failures (auth, 5xx) propagate instead of silently making delete a no-op.
  - daemond@0.1.8

## 2.1.15

### Patch Changes

- 1b639da: Add a unified persistent-volume surface: `CreateInstanceOptions.volumes` (create-time mounts), `compute.volume.create/get/list/delete` with multi-provider routing, and `instance.attachVolume`/`detachVolume` where the provider exposes runtime attach. Provider plumbing maps the unified `VolumeMount[]` onto each native wire shape (daytona `volumes[]`, e2b `volumeMounts`, modal `volumes` map, vercel `mounts`, namespace `volumes[]` with `persistency_kind`, northflank `volumesToAttach`, sandbox0 claim `mounts`, tenki `CreateOptions.volumes`, novita `volumeMounts`, createos `disks` attachments, plus volume managers for blaxel, declaw, beam, microsandbox, miosa).
- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - daemond@0.1.8

## 2.1.14

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - computesdk@4.1.12
  - daemond@0.1.8

## 2.1.13

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - daemond@0.1.8

## 2.1.12

### Patch Changes

- 16074f4: Serialize process-global provider credentials with a shared config gate

  Adds `createConfigGate` / `createConfigStamp` to `@computesdk/provider` and applies them to the adapters whose vendor SDKs hold credentials in module-global state: beam (`beamOpts` + singleton client), blaxel (`initialize()` mutates global settings), microsandbox (`setDefaultBackend`), and lightning (refactored from its local gate onto the shared one).

  Same-config operations still run concurrently. A different config waits for the active operations to drain, then installs itself once — so two API keys on one process can no longer clobber each other mid-request. Created and connected sandboxes are stamped with their config so instance operations (runCommand, filesystem, getUrl) re-enter the gate under their originating credentials.

  For `@computesdk/microsandbox` this replaces the one-backend-per-process pin that threw "Microsandbox supports one backend configuration per process": distinct explicit selections now serialize instead of failing.

  - daemond@0.1.8

## 2.1.11

### Patch Changes

- 7240d21: feat: sandbox egress router — `egress` option on `CreateSandboxOptions` plus a self-contained on-box MITM shim that terminates TLS for credentialed hosts and relays decrypted requests to an off-box credential injector; `sandbox.egress` reports `{ proxyUrl, caCertPath }` and `sandboxEgressEnvVars()` maps it to `HTTPS_PROXY`/`ALL_PROXY`/CA cert env vars
- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - daemond@0.1.8

## 2.1.10

### Patch Changes

- f1a8578: Add `sandbox.startProcess()` for interactive long-running processes: daemond gains stdin-capable detached jobs (`stdin`/`closeStdin` messages, bounded output buffers, `command.stdin.closed` events), and the provider factory implements `startProcess` once for all providers.
- Updated dependencies [f1a8578]
  - daemond@0.1.7
  - computesdk@4.1.9

## 2.1.9

### Patch Changes

- Updated dependencies [1157237]
  - daemond@0.1.6
  - computesdk@4.1.8

## 2.1.8

### Patch Changes

- 7e65fe7: fix(daemond): bootstrap node into sandboxes that lack a JS runtime. `daemonSeedScriptCommand` now resolves node from PATH, a cached bootstrap under `~/.computesdk/daemond`, or a pinned static build fetched through whatever the image ships (curl, wget, busybox wget, python3), and exits 127 with a clear `daemond:` capability error when none of that works. `parseSeedInvocationOutput` and the factory's daemon path now include the raw output tail / stderr so failures are diagnosable from job logs.
- Updated dependencies [7e65fe7]
  - daemond@0.1.5
  - computesdk@4.1.7

## 2.1.7

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - daemond@0.1.4

## 2.1.6

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - daemond@0.1.4

## 2.1.5

### Patch Changes

- 6ec91ff: Stream a command's output while it runs, over a provider's own process API. Providers can now implement `streamCommand` to serve `onStdout`/`onStderr` themselves instead of using the daemond SSE bridge, which needs a routable port inside the sandbox, and `streamCommandViaProcess` from `@computesdk/provider` does the whole lifecycle for them — deadline, best-effort kill, exit polling and recovering the tail when a follow connection drops — so a provider supplies only its start/follow/status/kill calls. Tensorlake is the first to use it, so a long-running command there reports line by line rather than only at exit.
  - daemond@0.1.4

## 2.1.4

### Patch Changes

- f3fe311: Add typed `SandboxResourceOptions` to `CreateSandboxOptions`

  - Introduce `SandboxResourceOptions` (CPU/memory/disk knobs), `RunloopLaunchParameters`, and `VercelSandboxResources` types, exported from `computesdk` and `@computesdk/provider`.
  - `CreateSandboxOptions` now extends `SandboxResourceOptions` and types `runtime`, `image`, `deploymentPlan`, `size`, `vmTier`, `resources`, and `launch_parameters`, so callers can replace `Record<string, any>` resource maps with `Partial<CreateSandboxOptions>` / `SandboxResourceOptions`.
  - `@computesdk/isorun`: cast `options.runtime` to the provider `Runtime` type now that the field is typed as `string`.
  - `@computesdk/runloop`: destructure `launch_parameters` out of passthrough options and merge it into the devbox `launch_parameters` instead of relying on the spread, fixing a type clash with the Runloop SDK's `LaunchParameters`.

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - daemond@0.1.4

## 2.1.3

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - daemond@0.1.4

## 2.1.2

### Patch Changes

- Updated dependencies [1519626]
  - daemond@0.1.4
  - computesdk@4.1.2

## 2.1.1

### Patch Changes

- eca5ec2: Remove `RunCommandOptions.daemon` from the public API and make command streaming callback-driven.

  `sandbox.runCommand(...)` now automatically uses daemon-backed streaming internally when `onStdout` and/or `onStderr` callbacks are provided.

  This also removes the need for daemon prewarming in callers and updates provider behavior/tests to treat streaming as an internal transport detail.

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1

## 2.1.0

### Minor Changes

- cc79d78: Add `daemond` as a runtime dependency and re-export daemon seed helpers/types from the `computesdk` package entrypoint.

  Also extend `RunCommandOptions` with an optional `daemon` field (`boolean | SeedScriptConfig`) so provider-backed sandboxes can opt into daemonized command execution via `sandbox.runCommand(...)`.

  In `@computesdk/provider`, add runtime handling for `runCommand(..., { daemon })` in generated sandbox instances: commands are routed through `daemond` seed launcher, parsed, and normalized into `CommandResult`.

  Also add daemon output callback support via `RunCommandOptions.onStdout` / `RunCommandOptions.onStderr`. When daemon SSE is available from a prior daemon invocation, callbacks receive streamed command chunks; otherwise callbacks receive final parsed stdout/stderr as fallback.

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0

## 2.0.0

### Major Changes

- aa4ca58: Remove `Runtime` concept from SDK

  The `Runtime` type (`'node' | 'python' | 'deno' | 'bun'`) and associated
  `getSupportedRuntimes()` method were originally designed to support a
  `runCode()` API that has since been removed. With no runtime-dispatch logic
  remaining in the SDK, these are dead API surface.

  **Breaking changes:**

  - `Runtime` type removed from `computesdk` public exports
  - `runtime` field removed from `SandboxInfo`
  - `getSupportedRuntimes(): Runtime[]` removed from the `Provider` interface
  - Provider implementations no longer need to (and cannot) implement `getSupportedRuntimes()`
  - Test suite no longer iterates per-runtime; tests run once per sandbox

  **Migration:** Remove any calls to `provider.getSupportedRuntimes()` and any
  references to `SandboxInfo.runtime` in your code.

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0

## 1.4.0

### Minor Changes

- 3ef4817: Add `@computesdk/hyperbrowser` browser provider and relax `BrowserSession.connectUrl` for list summaries.

  **`@computesdk/hyperbrowser`** (new package)

  - Wraps `@hyperbrowser/sdk` via the `defineBrowserProvider` factory, parallel to `@computesdk/browserbase`.
  - Implements session lifecycle (`create / getById / list / destroy / getConnectUrl`) using `wsEndpoint` as the connect URL, and maps `active/closed/error` to standard `running/completed/failed` statuses.
  - Maps session options: `stealth → useStealth`, `proxies (true | ProxyConfig[]) → useProxy / proxyServer / proxyCountry / proxyState / proxyCity` (Hyperbrowser supports a single proxy per session — first `ProxyConfig` wins), `viewport → screen`, `recording → enableWebRecording`, `logging → enableLogCapture`, `profileId → profile.{id, persistChanges}`, `region → region`, `timeout (sec) → timeoutMinutes`. `keepAlive` and `userMetadata` have no native equivalent.
  - Profiles: full CRUD via `client.profiles.*`.
  - Extensions: `create` materializes `Uint8Array`/`string` payloads to a temp file (the SDK only accepts `filePath`); `get` filters `client.extensions.list()`; `delete` throws because Hyperbrowser exposes no delete endpoint.
  - Logs: `client.sessions.eventLogs.list` mapped to `BrowserLog` (`captcha_error → error`, others → `info`).
  - Recordings: combines `getRecordingURL` and `getRecording` into a single `BrowserRecording` (`format: 'rrweb'`).

  **`@computesdk/provider`** (breaking type relaxation)

  - `BrowserSession.connectUrl` is now optional (`string | undefined`). Always populated by `create()` and `getById()`; may be omitted on entries returned by `list()` when the underlying provider's list endpoint doesn't include it. Callers needing a connectable URL for a listed session should use `provider.getConnectUrl(sessionId)`.
  - `BrowserSessionMethods.list` return type relaxed accordingly. `create` and `getById` continue to require `connectUrl: string`.
  - Consumers reading `session.connectUrl` directly may need to add a null check, e.g. `session.connectUrl?.startsWith('wss://')`.

  **`@computesdk/browserbase`** and **`@computesdk/kernel`**

  - No code change; both already populate `connectUrl` on every session method, so they satisfy the looser type. Patch bumps track the upstream provider relaxation.

- 371f667: Remove the legacy daemon/client subsystem.

  **Breaking changes (`computesdk`):**

  - Removed the `Sandbox` client class and its entire `src/client/` subsystem (WebSocket protocol, resources, terminal/run/server/watcher/file/env/sessionToken/magicLink/signal/auth/child namespaces).
  - Removed re-exports: `Sandbox`, `SandboxStatus`, `ProviderSandboxInfo`, `CommandExitError`, `isCommandExitError`, `TerminalInstance`, `FileWatcher`, `SignalService`, `WebSocketConstructor`, `encodeBinaryMessage`, `decodeBinaryMessage`, `MessageType`, `buildSetupPayload`, `encodeSetupPayload`, `SetupPayload`, `SetupOverlayConfig`.
  - Removed the 11 optional advanced namespaces (`terminal?`, `run?`, `server?`, `watcher?`, `file?`, `env?`, `sessionToken?`, `magicLink?`, `signal?`, `auth?`, `child?`) from the `SandboxInterface`.
  - Removed `SandboxOverlayConfig`, `SandboxServerConfig`, `SandboxHealthCheckConfig` types.
  - Removed `overlays` and `servers` fields from `CreateSandboxOptions`.

  These APIs were only wired against the daemon transport, which was removed from the published package earlier. No shipped provider implemented them.

  **Breaking changes (`@computesdk/workbench`):**

  - Removed `workbench connect <url> [token]` (required the deleted `Sandbox` client class).
  - Removed `workbench provider local` and local-daemon auto-attach (required the deleted `Sandbox` client class).
  - Removed `mode gateway|direct` toggle and `provider direct <name>` / `provider gateway <name>` aliases.
  - Dropped the `child`, `server`, and `terminal` REPL bindings — they delegated to daemon-only namespaces.
  - Dropped `ws` runtime dependency.

  **Breaking changes (`@computesdk/cli`):**

  - Removed `pty` mode. `compute connect`, `compute sandbox connect`, `workspace attach`, and `sandbox create --connect` now drop into the REPL (`runCommand`-based) instead of an interactive PTY shell.
  - Removed the `/shell` REPL command that dropped into PTY.

  **Other:**

  - `@computesdk/provider` drops the optional `findOrCreate` / `find` / `extendTimeout` fields from `SandboxMethods` (matching the earlier compute-wrapper cleanup).
  - 14 provider packages get a patch bump for internal destructuring cleanup (removed unused `overlays` / `servers` destructure targets).

### Patch Changes

- Updated dependencies [371f667]
  - computesdk@3.0.0

## 1.3.0

### Minor Changes

- a321f01: Remove hosted control-plane assumptions from `computesdk` and move to direct provider mode.

  ### `computesdk`

  - Remove gateway/control-plane transport from `compute`; `compute.sandbox.*` now routes directly to configured provider instances.
  - Replace legacy config pathways with direct provider configuration only:
    - `compute.setConfig({ provider })`
    - `compute.setConfig({ providers: [...] })`
  - Add multi-provider routing support with:
    - `provider` + `providers` support
    - `providerStrategy` (`priority` / `round-robin`)
    - `fallbackOnError`
    - per-call provider override (`{ provider: 'name' }`)
  - Remove legacy hosted/gateway modules and exports (`auto-detect`, `explicit-config`, provider env/config exports).
  - Replace provider compatibility tests with direct-provider contract tests and new CI integration coverage.

  ### `@computesdk/provider`

  - Remove deprecated `defineCompute` and compute-factory exports that depended on hosted control-plane behavior.
  - Keep direct provider APIs (`defineProvider`, `createCompute`, `defineInfraProvider`).

  ### `@computesdk/railway` and `@computesdk/render`

  - Remove control-plane compute wrapper behavior.
  - Package entrypoints now throw explicit migration errors explaining that these wrappers are no longer supported after control-plane removal.

  ### `@computesdk/workbench`

  - Remove dependency on deleted `computesdk` provider config exports.
  - Inline provider env/auth metadata and switch compute instantiation to direct provider instances in both mode paths.
  - This preserves workbench mode UX while removing legacy control-plane config usage.

  ### Migration Notes

  - Stop using legacy config shapes such as provider-name strings with control-plane keys.
  - Configure `computesdk` with provider instances from provider packages.
  - For infrastructure packages previously used as control-plane wrappers (`@computesdk/railway`, `@computesdk/render`), migrate to supported direct provider packages.

### Patch Changes

- Updated dependencies [a321f01]
  - computesdk@2.6.0

## 1.2.0

### Minor Changes

- 7c53d28: Add `buildShellCommand` utility to unify shell command building across providers

  Centralizes cwd/env handling into a single `buildShellCommand` function in
  `@computesdk/provider`, fixing bugs where env vars didn't work with cwd set
  (docker, sprites, hopx) and where values weren't properly quoted (namespace,
  sprites, hopx). All shell-based providers now use the shared utility.

## 1.1.0

### Minor Changes

- 3e6a91a: Add browser provider abstraction and Browserbase provider

  - Add `BrowserProvider` interface and `defineBrowserProvider()` factory to `@computesdk/provider` for building cloud browser providers, parallel to the existing sandbox provider pattern
  - Ship `@computesdk/browserbase` as the first browser provider, wrapping the `@browserbasehq/sdk` with support for session lifecycle, profiles (contexts), extensions, logs, and recordings
  - Add `runBrowserProviderTestSuite()` to `@computesdk/test-utils` for integration testing browser providers
  - Register `browserbase` in `BROWSER_PROVIDER_AUTH` and related config maps in `computesdk`

### Patch Changes

- Updated dependencies [3e6a91a]
  - computesdk@2.5.4

## 1.1.0

### Minor Changes

- 9a312d2: Add browser provider abstraction and Browserbase provider

  - Add `BrowserProvider` interface and `defineBrowserProvider()` factory to `@computesdk/provider` for building cloud browser providers, parallel to the existing sandbox provider pattern
  - Ship `@computesdk/browserbase` as the first browser provider, wrapping the `@browserbasehq/sdk` with support for session lifecycle, profiles (contexts), extensions, logs, and recordings
  - Add `runBrowserProviderTestSuite()` to `@computesdk/test-utils` for integration testing browser providers
  - Register `browserbase` in `BROWSER_PROVIDER_AUTH` and related config maps in `computesdk`

### Patch Changes

- Updated dependencies [9a312d2]
  - computesdk@2.5.4

## 1.1.0

### Minor Changes

- b34d97f: Add browser provider abstraction and Browserbase provider

  - Add `BrowserProvider` interface and `defineBrowserProvider()` factory to `@computesdk/provider` for building cloud browser providers, parallel to the existing sandbox provider pattern
  - Ship `@computesdk/browserbase` as the first browser provider, wrapping the `@browserbasehq/sdk` with support for session lifecycle, profiles (contexts), extensions, logs, and recordings
  - Add `runBrowserProviderTestSuite()` to `@computesdk/test-utils` for integration testing browser providers
  - Register `browserbase` in `BROWSER_PROVIDER_AUTH` and related config maps in `computesdk`

### Patch Changes

- Updated dependencies [b34d97f]
  - computesdk@2.5.4

## 1.0.33

### Patch Changes

- Updated dependencies [45f918b]
  - computesdk@2.5.3

## 1.0.33

### Patch Changes

- Updated dependencies [0b97465]
  - computesdk@2.5.3

## 1.0.32

### Patch Changes

- Updated dependencies [5f1b08f]
  - computesdk@2.5.2

## 1.0.29

### Patch Changes

- Updated dependencies [3c4e595]
  - computesdk@2.4.0

## 1.0.28

### Patch Changes

- Updated dependencies [d49d036]
  - computesdk@2.3.0

## 1.0.27

### Patch Changes

- Updated dependencies [5b010a3]
  - computesdk@2.2.1

## 1.0.26

### Patch Changes

- Updated dependencies [55b793e]
  - computesdk@2.2.0

## 1.0.25

### Patch Changes

- Updated dependencies [a5a7f63]
  - computesdk@2.1.2

## 1.0.24

### Patch Changes

- Updated dependencies [2c9468b]
  - computesdk@2.1.1

## 1.0.23

### Patch Changes

- Updated dependencies [9e7e50a]
  - computesdk@2.1.0

## 1.0.22

### Patch Changes

- Updated dependencies [e3ed89b]
  - computesdk@2.0.2

## 1.0.21

### Patch Changes

- Updated dependencies [53506ed]
  - computesdk@2.0.1

## 1.0.20

### Patch Changes

- Updated dependencies [9946e72]
  - computesdk@1.21.1

## 1.0.19

### Patch Changes

- Updated dependencies [7ba17e1]
  - computesdk@1.21.0

## 1.0.18

### Patch Changes

- Updated dependencies [2b30125]
- Updated dependencies [2b30125]
  - computesdk@1.20.0

## 1.0.17

### Patch Changes

- Updated dependencies [68b5296]
  - computesdk@1.19.0

## 1.0.16

### Patch Changes

- Updated dependencies [59147ac]
  - computesdk@1.18.2

## 1.0.15

### Patch Changes

- Updated dependencies [688ca54]
- Updated dependencies [688ca54]
  - computesdk@1.18.1

## 1.0.14

### Patch Changes

- Updated dependencies [128edac]
  - computesdk@1.18.0

## 1.0.13

### Patch Changes

- Updated dependencies [79c9fc5]
  - computesdk@1.17.0

## 1.0.12

### Patch Changes

- Updated dependencies [208a400]
  - computesdk@1.16.0

## 1.0.11

### Patch Changes

- Updated dependencies [25341eb]
  - computesdk@1.15.0

## 1.0.10

### Patch Changes

- Updated dependencies [0c58ba9]
  - computesdk@1.14.0

## 1.0.9

### Patch Changes

- Updated dependencies [3333388]
  - computesdk@1.13.0

## 1.0.8

### Patch Changes

- 4decff7: feat: Add @computesdk/gateway package and remove mode system

  - New `@computesdk/gateway` package with Railway infrastructure provider for gateway server use
  - New `defineInfraProvider()` factory for infrastructure-only providers
  - New `defineCompute()` factory for user-facing gateway routing
  - Simplified `@computesdk/railway` from ~270 lines to ~55 lines (routes through gateway)
  - Removed mode system (`ProviderMode`, `BaseProviderConfig`, `defaultMode`)
  - Configurable Docker image with `computesdk/compute:latest` default
  - Export `ExplicitComputeConfig` type from computesdk

- Updated dependencies [4decff7]
  - computesdk@1.12.1

## 1.0.7

### Patch Changes

- Updated dependencies [fdda069]
  - computesdk@1.12.0

## 1.0.6

### Patch Changes

- Updated dependencies [7c8d968]
  - computesdk@1.11.1

## 1.0.5

### Patch Changes

- Updated dependencies [40d66fc]
  - computesdk@1.11.0
  - @computesdk/cmd@0.4.1

## 1.0.4

### Patch Changes

- Updated dependencies [6b0c820]
  - @computesdk/cmd@0.4.0
  - computesdk@1.10.3

## 1.0.3

### Patch Changes

- acdc8c6: fix: align provider factory with clean command execution

  Updates all providers to use the new clean command signature introduced in #192.

  **Changes:**

  - Provider factory `runCommand` signature simplified from `(command, args?, options?)` to `(command, options?)`
  - All 13 providers updated to handle `cwd`, `env`, and `background` options by wrapping commands with shell constructs
  - Test suite updated to use clean command strings instead of args arrays

  **Related:**

  - Follows #192 which updated the gateway client to send clean commands
  - Part of the larger refactor to remove client-side command preprocessing

  **Migration:**
  Providers now receive clean command strings and handle options uniformly:

  ```typescript
  // Before
  runCommand(sandbox, "npm", ["install"], { cwd: "/app" });

  // After
  runCommand(sandbox, "npm install", { cwd: "/app" });
  ```

## 1.0.2

### Patch Changes

- Updated dependencies [07e0953]
  - computesdk@1.10.2

## 1.0.1

### Patch Changes

- fa18a99: # Grandmother/Mother/Children Architecture Refactor

  Major architectural refactoring that splits computesdk into a clean three-tier structure.

  ## New Architecture

  - **computesdk** (Grandmother) - User-facing SDK with gateway HTTP + Sandbox client
  - **@computesdk/provider** (Mother) - Provider framework for building custom providers
  - **Provider packages** (Children) - Import from @computesdk/provider

  ## Changes to computesdk

  - Removed `setConfig()`, `getConfig()`, `clearConfig()` methods from compute singleton
  - Removed `createCompute()` (moved to @computesdk/provider)
  - Gateway now uses direct HTTP implementation (not a provider)
  - Merged @computesdk/client into computesdk package
  - Renamed `sandbox.kill()` → `sandbox.destroy()`

  ## New @computesdk/provider Package

  Contains the provider framework extracted from computesdk:

  - `defineProvider()` function for defining custom providers (renamed from `createProvider()`)
  - `createCompute()` for direct mode
  - Provider types and interfaces (Provider, ProviderSandbox, etc.)
  - Universal Sandbox interface types

  ### Why `defineProvider()`?

  We renamed `createProvider()` to `defineProvider()` to match modern framework conventions and improve developer experience:

  **Pattern Recognition:**

  - Vite: `defineConfig()`
  - Nuxt: `defineNuxtConfig()`
  - Vue: `defineComponent()`

  **Better Semantics:**

  - `createProvider` implies creating an instance (it actually returns a factory definition)
  - `defineProvider` means "define what this provider is" (accurate to what it does)
  - More intuitive for developers familiar with modern frameworks

  **Example:**

  ```typescript
  import { defineProvider } from "@computesdk/provider";

  export const modal = defineProvider({
    name: "modal",
    defaultMode: "direct",
    sandbox: {
      /* ... */
    },
    methods: {
      /* ... */
    },
  });
  ```

  ## Provider Package Updates

  All 12 provider packages now:

  - Import `defineProvider` from @computesdk/provider
  - Import types from @computesdk/provider (which re-exports from computesdk)
  - Have @computesdk/provider as a dependency

  ## Migration Guide

  ### Gateway Mode (unchanged)

  ```typescript
  import { compute } from "computesdk";
  const sandbox = await compute.sandbox.create(); // Auto-detects from env
  ```

  ### Direct Mode (new location)

  ```typescript
  import { createCompute } from "@computesdk/provider";
  import { e2b } from "@computesdk/e2b";

  const compute = createCompute({ defaultProvider: e2b({ apiKey: "xxx" }) });
  const sandbox = await compute.sandbox.create();
  ```

  ### Method Rename

  ```typescript
  // Before
  await sandbox.kill();

  // After
  await sandbox.destroy();
  ```

- Updated dependencies [fa18a99]
  - computesdk@1.10.1
