# computesdk

## 4.2.11

### Patch Changes

- d2562b8: Exact sizes on the hosted platform. `sizeMatch: 'exact'` (or `defaults.sizeMatch`) on a `platform()` create or plan places only on providers whose box is exactly the size's vCPU and memory, where a size is otherwise a minimum; `PlatformSizeMatch` is exported. The CLI adds `--size-exact` to `new`, `sandboxes create`, `run`, `route`/`quote`, group creates and `tasks start`, its help lists each size's exact shape, and `route` prints the platform's size note when a minimum pick boots a bigger shape.

## 4.2.10

### Patch Changes

- 11fef54: A platform sandbox's `os` (`linux` or `macos`) is on `SandboxSummary` and `SandboxDetail`, as the platform now reports it on every sandbox; it is absent from older servers. On the CLI, `compute sandboxes options --os macos` lists only providers that boot macOS, with Mac sizes at Mac prices (`--os linux`, or none, lists Linux), size columns run smallest first including `2xlarge` and `3xlarge`, and `sandboxes get` and `list` say `macOS` on a Mac.
- 37831bf: Windows sandboxes: `os: 'windows'` is a standard OS. AWS EC2 boots it from a Windows Server AMI and runs commands through SSM `AWS-RunPowerShellScript`; Namespace boots bare Windows Server machines on amd64 (`shape.os: "windows"`). Windows instances run PowerShell, with a PowerShell filesystem fallback (`PowerShellFileSystem`) and the new `InstanceMethods.shell` hook. The CLI takes `--os windows`.

## 4.2.9

### Patch Changes

- 24ff1e6: Sizes take either spelling everywhere, in any case: a size class (`lg`) and its platform name (`large`) are the same size.

  - `sizeClass: 'large'` is `sizeClass: 'lg'`, and adapters and size resolvers still only see `lg`. New exports: `INSTANCE_SIZE_NAMES` and `canonicalInstanceSizeClass`.
  - The hosted `platform()` provider takes `size: 'lg'` as well as `size: 'large'`, and gains the missing `xsmall`. It now also takes `sizeClass`, sent as the platform `size`.
  - The CLI's `--size` (create, route, move, resize) and `--cap` take either spelling and send the platform name. Their help lists both spellings and says that a Mac with no size gets each provider's smallest Mac, not `medium`.

## 4.2.8

### Patch Changes

- 2244ef3: Add `compute.snapshot.waitUntilReady(snapshotId, { timeoutMs })`, which waits through the provider that created the snapshot until `create({ snapshotId })` can restore it. It resolves at once on providers whose snapshots are ready when `snapshot.create` returns, and throws when no configured provider has snapshots.
- 2244ef3: Add three instance declarations to `defineProvider`, exposed on `provider.sandbox`: `concurrentCommands: true` (overlapping `runCommand` calls run at the same time), `ociImages: true` (create's `image` boots any public OCI image) and `docker` (`DockerCapabilities`: the create options that boot an instance with a running Docker daemon). Declaring none means the provider lacks it. The conformance suite checks each declared one live: two overlapping commands start together, `alpine:3.20` boots through `image`, and the declared Docker create runs a container.
- 2244ef3: Declare snapshot capabilities in each adapter's `./metadata` entry (`snapshot.capabilities`, the same object `provider.snapshot.capabilities` returns), so routers can tell which providers snapshot and restore without loading a vendor SDK. Declared capabilities now state both halves: `snapshot.create` captures a running instance and `create({ snapshotId })` boots a new one from it. Boat, Lightning, OpenComputer and Runloop declare the snapshots they already took and restored; Heaven declares none for the Sandboxes API (`hprj_` keys), which has no snapshot manager.

## 4.2.7

### Patch Changes

- b78ab4f: Commands run through the ComputeSDK gateway now report whose time the request spent, as `result.timing`: `{ totalMs, gatewayMs, providerMs, runtimeMs, provider, gateway }`, in whole milliseconds. `gatewayMs` is the gateway's own work, including calls it adds at the provider (`gateway.reconnect`, `gateway.readiness`, …). `providerMs` is the provider doing what was asked (`provider.exec`, `provider.create`, …). `runtimeMs` is a command run through ComputeSDK's in-sandbox Runtime, whose tunnel and run can't be split yet. The three add up to `totalMs`, the platform's own time; your network to it comes on top.

  The SDK reads it from the platform's `Server-Timing` header, or from a streamed command's last event. A failed request carries it as `error.timing`. To see creates, pauses and resumes too, pass `platform({ onTiming })`: it's called with `{ method, path, status, timing }` for each timed request, including each attempt the SDK retries. Errors it throws are ignored.

  A server that doesn't send it, a 401 or 403, and a command over 790 s (it runs as a tracked process) leave `timing` absent. Nothing else about a result or an error changes.

## 4.2.6

### Patch Changes

- 93b483c: Daytona and Namespace boot macOS through the standard `os` option. Daytona creates Macs with `createMacos` from `base-macos` (or a captured macOS image named as `templateId`) on Macs the organization reserves, sized `lg`, `xl` and `2xl` in Mac cores, always with an explicit lifetime; a create with no reserved Mac free fails naming Daytona's code (`NO_FREE_SLOT`, `NO_ACTIVE_RESERVATION`, …). Namespace boots bare Apple silicon Macs with no container, sized `lg` (6x14), `xl` (12x28) and `2xl` (16x56), runs commands on the Mac through `/bin/sh` with a usable `PATH`, keeps create-time envs in `~/.computesdk/env`, and refuses the Linux container's options on a Mac. Both declare `os` in `./metadata`, and their size resolvers read `os: 'macos'` so metadata callers get Mac shapes. `applyOsPatch` merges nested native OS options (Namespace's `instanceOptions.shape.os`) beside a caller's own instead of refusing them. The CLI's `--os` help describes Mac sizes.

## 4.2.5

### Patch Changes

- 2986d38: Platform sandboxes no longer fail silently in benchmarks:

  - A command killed at its `timeout` has `timedOut: true` on its result. It still exits 124, but a command that exits 124 on its own no longer looks the same. The shell and streamed-process helpers that adapters share set it too. A platform command with a timeout over 790 s that is killed at it now exits 124 as well, instead of 128.
  - A result whose output was cut to its last 1 MiB has `truncated: true` and the full `stdoutBytes`/`stderrBytes`, and the SDK logs a warning.
  - `instances.list()` includes paused sandboxes, which are still billed for storage. `getInfo()` reports a paused sandbox as `stopped` (it used to say `running`), with `metadata.platformStatus: 'paused'` and `metadata.pausedAt`. Metadata also carries the `region` and the `requestedImage`.

## 4.2.4

### Patch Changes

- ebfa1a0: Add the standard `os` create option (`linux` or `macos`) and the `provider.os` declaration. Adapters boot Linux unless they declare otherwise; Tuist declares Linux and macOS (`os: 'macos'` sets `platform: 'darwin'`) and Offstage declares macOS only. The OS is resolved before the size, `compute` skips providers that cannot boot it, and the hosted platform forwards it. Tuist and Offstage gain `./metadata` entry points; Tuist now declares `getExpiresAt` and its command limit, without which it could not be constructed. The CLI takes `--os` on `create`, `run` and `route`, and `sandboxes settings set --os` sets the org's Sandboxes OS rule (what a create that names no OS boots), which `sandboxes settings` shows.

## 4.2.3

### Patch Changes

- 67caf06: GPU sizes now cover every GPU memory amount in the model table: `gpu-32`, `gpu-40`, `gpu-96`, `gpu-192` and `gpu-288` join the existing sizes, so a size picks the RTX 5090, A100 40 GB, RTX PRO 6000 or B300 instead of skipping to a bigger card. Modal refuses `gpuClass` with `runtime: 'vm'` before create, since VM Sandboxes are CPU-only. A GPU patch no longer reports a conflict for the same nested value written with its keys in another order.

## 4.2.2

### Patch Changes

- 93c4a41: Add standard GPU requests: `gpuClass` takes a GPU size (`gpu-16` to `gpu-180`, the least GPU memory per GPU) or exact models, a count of 1, 2, 4 or 8, and `spot` (off by default). Adapters declare their GPUs with a `gpus` resolver (`provider.gpus.list()` / `resolve()`), and a create records what it booted as `instance.gpuPlacement`. Modal declares its GPU Sandboxes (all preemptible, so spot-only); Daytona v0 declares on-demand and spot GPUs.

## 4.2.1

### Patch Changes

- 24f2d0e: Add sandbox compose options (`template`, `modules`, `connections`, `repos`, `prompt`, `setupScript`) to the platform SDK and `compute new` / `compute instances create`, and add `templates` (CRUD + `build`) and `connections` commands under both `compute instances` and top-level `compute`.

## 4.2.0

### Minor Changes

- 1d795be: Sandbox groups: create N sandboxes together and get them back once all are ready.

  - SDK: `compute.instances.createMany({ count, spares, readyTimeoutMs, deadlineMs, maxAttempts, ...createOptions })` creates a group through the ComputeSDK platform router (`POST /api/v1/sandboxes/groups`), waits until it is ready, and returns ordinary instance handles plus `release()`. `spares` starts extras and keeps the first `count` ready; with `deadlineMs`, slow and failed creates are replaced until then. A group with nothing ready throws `InstanceGroupError` with the reason. Other providers refuse `createMany`.
  - CLI: `compute new --count N [--spares --ready-timeout --deadline --max-attempts]` creates a group and prints the ready sandbox IDs (`-q` prints only the IDs); `compute sandboxes group <id> [--wait | --release]` reads, waits for, or releases one.

## 4.1.40

### Patch Changes

- c742c3c: `extendLifetime(ms)` now moves an instance's deadline `ms` later on every adapter: a sandbox due at 3pm, extended by 1h, is due at 4pm. Before, some adapters set the deadline to now + ms (which could shorten it) and others only lengthened it to now + ms.

  - New `instance.getExpiresAt()`: the current deadline, read fresh from the provider (`null` when there is none). Every adapter with `extendLifetime` has it, and the factory refuses one without it, so a caller can bring a deadline to a target by extending `target - getExpiresAt()`.
  - Adapters read the current deadline fresh at extend time and never add a deadline to a sandbox that has none. beam, isorun, run-cloud and sandbox0 can't report or move their deadline by an amount, so they no longer offer `extendLifetime`.
  - The platform provider adds to the sandbox's current timeout, so paused time no longer inflates an extension, and gains `pause()`/`resume()` and the `requirePause` create option.
  - Adapters with plan-dependent limits take an optional `lifetimePlan` config; with it, `minLifetimeMs` is checked against that plan's limit instead of the lowest one. New core helpers `lifetimeForPlan` and `extendFromNowMs`.
  - CLI: `sandboxes extend --for` adds to the timeout; `--timeout-ms` is validated (and accepts `2h`) and must cover `--min-lifetime`.
  - Removed unused `extensionBasis`, the never-thrown `exceeds` error code and `lifetimeCeilingMs`.

## 4.1.39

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

## 4.1.38

### Patch Changes

- 34e2008: Add sandbox pause and resume to the CLI. `compute instances pause [id]` and `compute instances resume [id]` pause a running instance (no compute billed, timeout stopped) and bring it back. `--pause files|memory` on `new`, `create`, `run` and `route` places only on providers that can pause, and `compute {instances,actions} settings set --pause files|memory|none` sets the org's routing rule, which `settings` shows. `get` and `list` show a paused instance, `list --status paused` filters to them, and `extend --for` counts running time, so paused time no longer shortens an extension. `SandboxSummary` gains the optional `pausedAt`, `pausedMs` and `pausedStorageUsd` fields.

## 4.1.37

### Patch Changes

- Updated dependencies [4d95bcb]
  - @computesdk/cmd@0.4.3
  - daemond@0.1.12

## 4.1.36

### Patch Changes

- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
  - daemond@0.1.12

## 4.1.35

### Patch Changes

- 6bbe60d: `LifetimeCapabilities` gains `unbounded: true` for a provider that never ends an instance on its own. A missing `maxMs` alone now means the limit is unknown, not unlimited. `maxMs` is the longest an instance can stay running, extensions included; an idle timer or an expiry that pauses the instance doesn't count. A provider that declares both `maxMs` and `unbounded` fails when it is defined. The `extendLifetime` docs now say that the deadline becomes `ms` from now, and that a vendor that can only add time adds what that takes.
  - daemond@0.1.12

## 4.1.34

### Patch Changes

- 30b0f74: Platform provider: `create({ egress })` no longer throws "supports size, or cpus/memoryMb/diskMb". It sends `egress: true` to the platform (never the injector URL or token), and the factory starts the router as on other providers. `getById` now skips probing the sandbox for the router's pointer file when the platform reports `egress: false`, which saves one file read per reconnect for sandboxes created without a router. Providers can opt in through the new optional `egressRequested` instance method.
  - daemond@0.1.12

## 4.1.33

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
  - daemond@0.1.12

## 4.1.32

### Patch Changes

- 47a8b0a: `compute.snapshot.delete` only deletes a snapshot through the provider that created it when that provider is known, so a missing snapshot is no longer deleted by name on another provider.
  - daemond@0.1.12

## 4.1.31

### Patch Changes

- Updated dependencies [11dc99b]
  - daemond@0.1.12

## 4.1.30

### Patch Changes

- a0cef93: `compute.instances.create({ ports: [3000] })` through the ComputeSDK platform now exposes those ports at create. Modal, Vercel and Buddy only open ports when a sandbox is created, so `getUrl({ port })` for an undeclared port fails there; other providers ignore the option.
  - daemond@0.1.11

## 4.1.29

### Patch Changes

- 1458aba: Raise the hosted buffered command timeout to 790 seconds. Longer SDK requests automatically follow a tracked sandbox process, and timed CLI jobs have a sandbox-side deadline if the CLI disconnects. On images that can't run tracked processes (bare Alpine without Node.js), long SDK commands warn and run once with a 790-second timeout. A long SDK command whose job can no longer be followed is killed instead of left running.
- Updated dependencies [1de7f3a]
- Updated dependencies [d7ebe84]
  - daemond@0.1.11

## 4.1.28

### Patch Changes

- 315fe3d: Add sandbox create dry runs. `compute new --dry-run` and `compute instances create --dry-run` send the create with `dryRun: true` and print the plan (placement, rate, estimated cost, hold against balance, the router walk with each entry's verdict, how `auto`/`cheapest` spread creates across managed accounts and at what rate, cooling providers, warm-pool eligibility and replay) without creating anything; `--json` prints the plan and the command exits 1 when it cannot place. The SDK adds `compute.instances.plan(options)` (also `compute.sandbox.plan` and the platform provider's `instances.plan`), taking the same options as create and resolving with a typed `SandboxPlan`; the plan types are exported from `computesdk` and `@computesdk/platform`. Against a server that does not yet support `dryRun`, a plan that comes back as a created sandbox destroys that sandbox and fails with `dry_run_unsupported`.
- c2bf480: Sandbox creates and plans through the platform router take per-request routing overrides: `strategy` (`auto` | `cheapest` | `custom`), `byok` (`off` | `first` | `fallback` | `only`), `only` and `ignore` (provider names). They also work in `platform({ defaults })`, and a call's values merge field by field over the defaults. Router options can't be combined with `providerOrder`: a call's `providerOrder` replaces the default router options, and the call's router options replace a default `providerOrder`. To pin one provider and choose whose account pays, use `only: ['e2b']` with `byok`. Previously, passing any of these options threw `The platform provider supports size, or cpus/memoryMb/diskMb`. The org's saved routing settings still apply to anything a request leaves out, and an org with `lockOverrides` refuses these options.
  - daemond@0.1.10

## 4.1.27

### Patch Changes

- eeeb0f4: Declare documented US sandbox placement and accept native region selection for MIOSA, Railway, Sail and Uno. Discover regional account placement from the configured key, domain or endpoint where supported. Use E2B's configured deployment domain for sandbox, snapshot, template and volume operations.
  - daemond@0.1.10

## 4.1.26

### Patch Changes

- bdbea1c: `getUrl({ port, newToken: true })` replaces a token port's token and returns the new URL, so URLs handed out before stop working. Orble supports it and throws for a port that isn't shared by token; other providers and the gateway throw instead of returning the old URL. Providers opt in with `replacesUrlTokens: true`.
  - daemond@0.1.10

## 4.1.25

### Patch Changes

- b9a5708: Add standard US regions (`us`, `us-east`, `us-central`, `us-south`, `us-west`) as an opt-in `regionClass` create option (one area or an ordered list; a preference unless `regionMode: 'only'`), with `provider.regions` placement declarations for Vercel, Blaxel, Modal, Daytona, Agent37, Archil, E2B and Styne. The hosted platform provider forwards `regionClass` and `regionMode`.
  - daemond@0.1.10

## 4.1.24

### Patch Changes

- 05ed179: Fail fast when a Blaxel create mounts a volume that a running sandbox holds: the adapter marks that error `volumeHeld: true` and `withVolumeSettle` rethrows such errors at once instead of retrying for the 180 s settle window. A holder that is being deleted is still waited for.
  - daemond@0.1.10

## 4.1.23

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - @computesdk/cmd@0.4.2
  - daemond@0.1.10

## 4.1.22

### Patch Changes

- eaec2cd: Add the `3xl` standard size (32 vCPU / 64 GiB). Size mappings can now record the provider's listed shape in `resolved` (including `diskMiB`). vCPU picks the size: a shape needs at least the size's vCPU and fewer than the next size's. Memory is a floor with a 10% tolerance (`INSTANCE_SIZE_MEMORY_TOLERANCE`): extra RAM is allowed, and RAM below the size needs `belowStandard` with the provider limit and is recorded as `memoryShortfallMiB`. Archil `3xl` is now supported (32 vCPU / 64 GiB); Namespace maps `xs` to its 1x2 minimum shape and `3xl` to 32x64.
  - daemond@0.1.9

## 4.1.21

### Patch Changes

- ce6d638: Add `public`/`label` options to `getUrl`: `getUrl({ port, public: true })` returns a permanent, unauthenticated port URL (Agent37 public ports) instead of the provider's ephemeral signed URL. The platform router forwards it via `POST /api/v1/sandboxes/{id}/urls`.
  - daemond@0.1.9

## 4.1.20

### Patch Changes

- b979719: The `platform` provider now forwards `type` to `POST /api/v1/sandboxes`, so adapters with an instance-type concept (Agent37 `default` | `performance` | `vm`) can be driven through the platform.
  - daemond@0.1.9

## 4.1.19

### Patch Changes

- 1fc7e73: Bundle the ComputeSDK router in computesdk and use it by default for the compute.instances singleton. Include saved CLI login resolution, retain explicit provider routing, and share the provider/runtime and platform exports with the compatibility packages.
  - daemond@0.1.9

## 4.1.18

### Patch Changes

- Updated dependencies [1fb3804]
  - daemond@0.1.9

## 4.1.17

### Patch Changes

- 8e11040: `CreateSnapshotOptions` gains an optional `scope: 'disk' | 'full'` hint (both the universal-instance and provider-factory surfaces).

  `snapshot.create` now tries a live full-scope capture first — `Snapshot.builder(name).fromSandbox(id).full().guestFlush('auto')` — so on backends that support it (SDK `scope: "full"` / checkpoint), the source keeps running and memory/process state is preserved. When the backend rejects live capture, it falls back to the previous disk-only stop/capture/restart path. Restores of `scope === "full"` snapshots request `cowMemory()` so the captured execution resumes.

  - daemond@0.1.8

## 4.1.16

### Patch Changes

- 1904e82: Snapshot capabilities can say what happens to the source (`kept`, `stopped`, `destroyed`), which paths a restore leaves out, whether one snapshot forks into many instances, and whether it needs `snapshot.waitUntilReady()` before restoring. Providers can declare a lifetime (`provider.sandbox.lifetime`) and expose `instance.extendLifetime()`. The conformance suite runs the pause and snapshot tests whenever a provider declares them, and its pause test keeps its probe process alive with `startProcess`.
- 1904e82: Add optional `instance.pause()`/`resume()` (providers implement `pause`/`resume` and declare `pauseCapabilities`, surfaced as `provider.sandbox.pause`) and `snapshot.capabilities` describing what a snapshot keeps (`scope`, `path`, `memory`, `destroysSource`, `createOptions`). The conformance suite gains opt-in `supportsPauseResume` and `supportsSnapshots` tests.
- 4924af5: Background processes and streaming `runCommand` now default to a POSIX-shell process tier built on the provider's plain `runCommand` (no Node, daemon or download; works on Alpine/busybox). Order: provider-native `streamCommand`/`startProcess` hooks, then the shell tier, then daemond only with `processRuntime: 'daemond'`. Adds the `startProcess` provider hook, `instance.processRuntime`, `instance.attachProcess(jobId)`, and process-runtime coverage in the test-utils conformance suite.
  - daemond@0.1.8

## 4.1.15

### Patch Changes

- 24803d6: Add additive standard CPU/RAM sizeClass requests, immutable pure provider capability resolution and request metadata, with typed pre-create failures instead of silently ignored or default-sized requests. Initially map sm/md/lg/xl for Namespace Linux amd64 and new Archil persistent VMs; preserve every legacy create path without sizeClass. Other mappings remain explicitly unknown; no builds, live availability checks, or consumer migrations are performed.
  - daemond@0.1.8

## 4.1.14

### Patch Changes

- 0a54571: New `@computesdk/platform` provider: hosted ComputeSDK Platform sandboxes behind the same `compute`/`sandbox` interface — market placement, own-keys provider orders, quotes and org billing handled server-side. The shared transport (`PlatformClient`, `PlatformApiError`, `PlatformClientError`, `resolvePlatformAuth`, SSE readers) moved out of the CLI into this package; the CLI imports it and keeps the old `actions-client` names re-exported for one release. `compute sandboxes exec` gains `--cwd` and `-e/--env` like `spawn`. In `computesdk`, `createWithFallback` now rethrows immediately on an error flagged `fallback: false`, and the all-failed error keeps the original errors on `.errors`.
  - daemond@0.1.8

## 4.1.13

### Patch Changes

- d7d8efc: Volume surface review fixes: list() no longer swallows real provider failures (only the not-supported stub), delete() only targets the known owning provider, novita create-mounts resolve the volume name (not the native object), namespace delete resolves id→tag, and createos snapshot forks attach requested volumes post-fork.
- 1b639da: Add a unified persistent-volume surface: `CreateInstanceOptions.volumes` (create-time mounts), `compute.volume.create/get/list/delete` with multi-provider routing, and `instance.attachVolume`/`detachVolume` where the provider exposes runtime attach. Provider plumbing maps the unified `VolumeMount[]` onto each native wire shape (daytona `volumes[]`, e2b `volumeMounts`, modal `volumes` map, vercel `mounts`, namespace `volumes[]` with `persistency_kind`, northflank `volumesToAttach`, sandbox0 claim `mounts`, tenki `CreateOptions.volumes`, novita `volumeMounts`, createos `disks` attachments, plus volume managers for blaxel, declaw, beam, microsandbox, miosa).
  - daemond@0.1.8

## 4.1.12

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
  - daemond@0.1.8

## 4.1.11

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
  - daemond@0.1.8

## 4.1.10

### Patch Changes

- 7240d21: feat: sandbox egress router — `egress` option on `CreateSandboxOptions` plus a self-contained on-box MITM shim that terminates TLS for credentialed hosts and relays decrypted requests to an off-box credential injector; `sandbox.egress` reports `{ proxyUrl, caCertPath }` and `sandboxEgressEnvVars()` maps it to `HTTPS_PROXY`/`ALL_PROXY`/CA cert env vars
- Updated dependencies [7240d21]
  - daemond@0.1.8

## 4.1.9

### Patch Changes

- f1a8578: Add `sandbox.startProcess()` for interactive long-running processes: daemond gains stdin-capable detached jobs (`stdin`/`closeStdin` messages, bounded output buffers, `command.stdin.closed` events), and the provider factory implements `startProcess` once for all providers.
- Updated dependencies [f1a8578]
  - daemond@0.1.7

## 4.1.8

### Patch Changes

- Updated dependencies [1157237]
  - daemond@0.1.6

## 4.1.7

### Patch Changes

- Updated dependencies [7e65fe7]
  - daemond@0.1.5

## 4.1.6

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
  - daemond@0.1.4

## 4.1.5

### Patch Changes

- 3914faa: Fix disk sizing on sandbox create: `ephemeralDiskMb` was passed under a name the Tensorlake SDK's `Sandbox.create` ignores — it now maps to `diskMb`, so the requested disk size is honored. `SandboxResourceOptions` gains a typed `diskMb` field (Tensorlake), and the adapter accepts `diskMb` directly with `ephemeralDiskMb` kept as an alias.
  - daemond@0.1.4

## 4.1.4

### Patch Changes

- f3fe311: Add typed `SandboxResourceOptions` to `CreateSandboxOptions`

  - Introduce `SandboxResourceOptions` (CPU/memory/disk knobs), `RunloopLaunchParameters`, and `VercelSandboxResources` types, exported from `computesdk` and `@computesdk/provider`.
  - `CreateSandboxOptions` now extends `SandboxResourceOptions` and types `runtime`, `image`, `deploymentPlan`, `size`, `vmTier`, `resources`, and `launch_parameters`, so callers can replace `Record<string, any>` resource maps with `Partial<CreateSandboxOptions>` / `SandboxResourceOptions`.
  - `@computesdk/isorun`: cast `options.runtime` to the provider `Runtime` type now that the field is typed as `string`.
  - `@computesdk/runloop`: destructure `launch_parameters` out of passthrough options and merge it into the devbox `launch_parameters` instead of relying on the spread, fixing a type clash with the Runloop SDK's `LaunchParameters`.
  - daemond@0.1.4

## 4.1.3

### Patch Changes

- 607a11b: Redesign `@computesdk/bench` with a suite-based API and move benchmark recording into the bench package.

  **`@computesdk/bench` (breaking)**

  - Replace single-shot `bench.run(operation, fn, options)` with a suite API: `bench.add(name, fn)` + `bench.run(options)`
  - `createBench()` now requires a `label` field — the human-readable suite name used as the primary grouping key in benchmark events
  - Task functions receive a `BenchContext` (`ctx.iteration`, `ctx.phase`, `ctx.taskName`, `ctx.log(...)`) instead of a bare iteration index
  - `ctx.log()` entries are attached as redacted `logs[]` on the benchmark span for that iteration
  - Remove `sdkVersion` from `BenchConfig` — version is now auto-detected via build-time injection
  - Add optional `apiUrl` / `apiKey` on `BenchConfig`; when omitted, events are local-only via `onEvent`
  - Upload benchmark events in background batches with a bounded queue and best-effort final flush
  - Add optional `groupId` and `shard` metadata for multi-process/sharded benchmark runs
  - Add optional `captureOutput.file` / `captureOutput.flushInterval` to emit tailed process output as `benchmark.output` events
  - Return type changes from `BenchResult` to `BenchSuiteResult` with per-task stats

  **`@computesdk/bench` benchmark primitives**

  - Add `BenchSuiteEvent` (`benchmark.suite`) emitted once per `bench.run()` with label, task names, provider, iterations, and warmup
  - Add `BenchEvent`, `BenchSpanEvent`, `BenchOutputEvent`, and `BenchAttempt` types
  - Add shared benchmark helpers for IDs, runtime detection, error codes, and event emission
  - Print a Tinybench-style summary table to stdout after `bench.run()` completes

  **`computesdk` (patch)**

  - Remove the experimental automatic telemetry configuration/export surface while bench is redesigned independently
  - daemond@0.1.4

## 4.1.2

### Patch Changes

- Updated dependencies [1519626]
  - daemond@0.1.4

## 4.1.1

### Patch Changes

- eca5ec2: Remove `RunCommandOptions.daemon` from the public API and make command streaming callback-driven.

  `sandbox.runCommand(...)` now automatically uses daemon-backed streaming internally when `onStdout` and/or `onStderr` callbacks are provided.

  This also removes the need for daemon prewarming in callers and updates provider behavior/tests to treat streaming as an internal transport detail.

## 4.1.0

### Minor Changes

- cc79d78: Add `daemond` as a runtime dependency and re-export daemon seed helpers/types from the `computesdk` package entrypoint.

  Also extend `RunCommandOptions` with an optional `daemon` field (`boolean | SeedScriptConfig`) so provider-backed sandboxes can opt into daemonized command execution via `sandbox.runCommand(...)`.

  In `@computesdk/provider`, add runtime handling for `runCommand(..., { daemon })` in generated sandbox instances: commands are routed through `daemond` seed launcher, parsed, and normalized into `CommandResult`.

  Also add daemon output callback support via `RunCommandOptions.onStdout` / `RunCommandOptions.onStderr`. When daemon SSE is available from a prior daemon invocation, callbacks receive streamed command chunks; otherwise callbacks receive final parsed stdout/stderr as fallback.

## 4.0.0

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

## 3.0.0

### Major Changes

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

## 2.6.0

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

## 2.5.4

### Patch Changes

- 3e6a91a: Add browser provider abstraction and Browserbase provider

  - Add `BrowserProvider` interface and `defineBrowserProvider()` factory to `@computesdk/provider` for building cloud browser providers, parallel to the existing sandbox provider pattern
  - Ship `@computesdk/browserbase` as the first browser provider, wrapping the `@browserbasehq/sdk` with support for session lifecycle, profiles (contexts), extensions, logs, and recordings
  - Add `runBrowserProviderTestSuite()` to `@computesdk/test-utils` for integration testing browser providers
  - Register `browserbase` in `BROWSER_PROVIDER_AUTH` and related config maps in `computesdk`

## 2.5.4

### Patch Changes

- 9a312d2: Add browser provider abstraction and Browserbase provider

  - Add `BrowserProvider` interface and `defineBrowserProvider()` factory to `@computesdk/provider` for building cloud browser providers, parallel to the existing sandbox provider pattern
  - Ship `@computesdk/browserbase` as the first browser provider, wrapping the `@browserbasehq/sdk` with support for session lifecycle, profiles (contexts), extensions, logs, and recordings
  - Add `runBrowserProviderTestSuite()` to `@computesdk/test-utils` for integration testing browser providers
  - Register `browserbase` in `BROWSER_PROVIDER_AUTH` and related config maps in `computesdk`

## 2.5.4

### Patch Changes

- b34d97f: Add browser provider abstraction and Browserbase provider

  - Add `BrowserProvider` interface and `defineBrowserProvider()` factory to `@computesdk/provider` for building cloud browser providers, parallel to the existing sandbox provider pattern
  - Ship `@computesdk/browserbase` as the first browser provider, wrapping the `@browserbasehq/sdk` with support for session lifecycle, profiles (contexts), extensions, logs, and recordings
  - Add `runBrowserProviderTestSuite()` to `@computesdk/test-utils` for integration testing browser providers
  - Register `browserbase` in `BROWSER_PROVIDER_AUTH` and related config maps in `computesdk`

## 2.5.3

### Patch Changes

- 45f918b: Add Upstash Box provider package with support for sandbox CRUD, code execution, shell commands, filesystem operations, preview URLs, and snapshots

## 2.5.3

### Patch Changes

- 0b97465: Add Upstash Box provider package with support for sandbox CRUD, code execution, shell commands, filesystem operations, preview URLs, and snapshots

## 2.5.2

### Patch Changes

- 5f1b08f: feat: add Freestyle as a new compute provider with Node.js and Python runtime support

## 2.4.0

### Minor Changes

- 3c4e595: Add sprites provider package

## 2.3.0

### Minor Changes

- d49d036: implement refactored provider package for namespace

## 2.2.1

### Patch Changes

- 5b010a3: Fix filesystem operations for absolute paths

  The `encodeFilePath` function was incorrectly stripping the leading slash from absolute paths, causing `readFile`, `getFile`, `deleteFile`, and `checkFileExists` to fail when using absolute paths like `/tmp/foo.txt`.

  Before: `readFile("/tmp/foo.txt")` would send `GET /files/tmp/foo.txt` (relative path)
  After: `readFile("/tmp/foo.txt")` now sends `GET /files//tmp/foo.txt` (absolute path preserved)

  This fix ensures the server can correctly distinguish between absolute and relative file paths.

## 2.2.0

### Minor Changes

- 55b793e: add render to autodetect

## 2.1.2

### Patch Changes

- a5a7f63: Fix edge gateway timeout by sending X-Request-Timeout header and add timeout option to runCommand()

## 2.1.1

### Patch Changes

- 2c9468b: Fix ready() method to pass through the healthy property from the API response

## 2.1.0

### Minor Changes

- 9e7e50a: update gateway headers for codesandbox auth

## 2.0.2

### Patch Changes

- e3ed89b: feat(sdk): add support for smart overlay strategy

## 2.0.1

### Patch Changes

- 53506ed: Introducing ComputeSDK 2.0 with the Sandbox Gateway.

  The Gateway allows you to use the same SDK with ANY provider—including your existing cloud infrastructure—by simply bringing your own keys. Change providers by updating environment variables, not code.

  **Supported Providers (8):** E2B, Modal, Railway, Vercel, Daytona, Render, Blaxel, and Namespace.

  **New Features:**

  - **Namespaces**: Organize sandboxes by user, project, or entity. Combined with named sandboxes, enables idempotent creation via `compute.sandbox.findOrCreate()`.

  - **Servers**: Supervised processes with full lifecycle management:

    - `install` command that runs before `start` (e.g., `npm install`)
    - Restart policies: `never`, `on-failure`, `always`
    - Health checks for readiness detection
    - Graceful shutdown with SIGTERM/SIGKILL handling

  - **Overlays**: Instantly bootstrap sandboxes from template directories:

    - `smart` strategy uses symlinks for instant setup
    - Background copying for heavy directories
    - `waitForCompletion` option to block until ready

  - **Client-Side Access**: Delegate sandbox access to browser clients securely:

    - Session tokens for scoped credentials
    - Magic links for one-click browser authentication

  - **File Watchers**: Real-time filesystem change events via WebSocket

  - **Signal Service**: Port detection and error events for dev server workflows

  - **Environment Management**: First-class `.env` file operations

## 2.0.0

### Major Changes

- Introducing the **Sandbox Gateway** as a first-class citizen in ComputeSDK v2.

  The Gateway allows you to use the same SDK with ANY provider—including your existing cloud infrastructure—by simply bringing your own keys. Change providers by updating environment variables, not code.

  **Supported Providers (8):** E2B, Modal, Railway, Vercel, Daytona, Render, Blaxel, and Namespace.

### New Features

- **Namespaces**: Organize sandboxes by user, project, or entity. Combined with named sandboxes, enables idempotent creation via `compute.sandbox.findOrCreate()`.

- **Servers**: Supervised processes with full lifecycle management:

  - `install` command that runs before `start` (e.g., `npm install`)
  - Restart policies: `never`, `on-failure`, `always`
  - Health checks for readiness detection
  - Graceful shutdown with SIGTERM/SIGKILL handling

- **Overlays**: Instantly bootstrap sandboxes from template directories:

  - `smart` strategy uses symlinks for instant setup
  - Background copying for heavy directories
  - `waitForCompletion` option to block until ready

- **Client-Side Access**: Delegate sandbox access to browser clients securely:

  - Session tokens for scoped credentials
  - Magic links for one-click browser authentication

- **File Watchers**: Real-time filesystem change events via WebSocket

- **Signal Service**: Port detection and error events for dev server workflows

- **Environment Management**: First-class `.env` file operations

## 1.21.1

### Patch Changes

- 9946e72: Add server health check support

  - Add `health_check` configuration option to `ServerStartOptions` and `SandboxServerConfig`
  - Add `HealthCheckConfig` interface with `path`, `interval_ms`, `timeout_ms`, and `delay_ms` options
  - Add `healthy` and `health_status` fields to `ServerInfo` response
  - Add `healthy` field to `ReadyResponse` for overall health status
  - Add `healthy` and `health_check` fields to `SandboxServerInfo` in ready response

## 1.21.0

### Minor Changes

- 7ba17e1: Add configurable gateway request timeouts for compute API calls.

## 1.20.0

### Minor Changes

- 2b30125: Add readiness support, setup payload helpers, and setup-aware sandbox creation options.
- 2b30125: Add readiness support, setup payload helpers, and expanded sandbox/server creation options.

## 1.19.0

### Minor Changes

- 68b5296: Add readiness support, setup payload helpers, and expanded sandbox/server creation options.

## 1.18.2

### Patch Changes

- 59147ac: Add `snapshotId` to ComputeSDK sandbox create options for provider-specific snapshot creation.

## 1.18.1

### Patch Changes

- 688ca54: Fix `sandbox.terminal.retrieve(id)` to return a writable `TerminalInstance` instead of a static `TerminalResponse`.
- 688ca54: feat(sdk): add support for smart overlay strategy

## 1.18.0

### Minor Changes

- 128edac: refactor render package for gateway

## 1.17.0

### Minor Changes

- 79c9fc5: update websockets in setConfig and GatewayConfig

## 1.16.0

### Minor Changes

- 208a400: Add waitForCompletion support for overlay and background commands

  - `overlay.create({ waitForCompletion: true })` - blocks until background copy is done
  - `overlay.waitForCompletion(id)` - wait for an existing overlay's copy to complete
  - `run.command('cmd', { background: true, waitForCompletion: true })` - wait for background command
  - `run.waitForCompletion(terminalId, cmdId)` - wait for background command manually
  - Background command results now include `cmdId` and `terminalId` for manual tracking

## 1.15.0

### Minor Changes

- 25341eb: Breaking: Update SDK types to match server-core PR #95 API changes

  **Server API Changes:**

  - Rename `command` field to `start` in `ServerStartOptions` and `ServerInfo`
  - Add `install` optional field for install commands that run before start (e.g., "npm install")
  - Add `installing` status to `ServerStatus` type

  **Overlay API Changes:**

  - Rename `symlinkedFiles`/`symlinkedDirs` to `copiedFiles`/`copiedDirs` in `OverlayStats`
  - Add `ignore` option to `CreateOverlayOptions` for glob patterns to exclude (e.g., `["node_modules", "*.log"]`)
  - Update documentation to reflect direct file copying instead of symlinking

  Migration:

  ```typescript
  // Before
  await sandbox.server.start({ slug: "api", command: "npm run dev" });
  console.log(server.command);

  // After
  await sandbox.server.start({ slug: "api", start: "npm run dev" });
  // Or with install:
  await sandbox.server.start({
    slug: "api",
    install: "npm install",
    start: "npm run dev",
  });
  console.log(server.start);

  // Overlay stats
  console.log(overlay.stats.copiedFiles); // was: symlinkedFiles
  console.log(overlay.stats.copiedDirs); // was: symlinkedDirs
  ```

## 1.14.0

### Minor Changes

- 0c58ba9: Add server logs API for retrieving captured output from managed servers

  - Add `sandbox.server.logs(slug)` to retrieve combined stdout/stderr logs
  - Add `sandbox.server.logs(slug, { stream: 'stdout' })` to get only stdout
  - Add `sandbox.server.logs(slug, { stream: 'stderr' })` to get only stderr
  - Returns `ServerLogsInfo` with slug, stream type, and logs content

## 1.13.0

### Minor Changes

- 3333388: Add filesystem overlay API for instant sandbox setup from template directories

  - Add `sandbox.filesystem.overlay.create({ source, target })` to create overlays
  - Add `sandbox.filesystem.overlay.list()` to list all overlays
  - Add `sandbox.filesystem.overlay.retrieve(id)` to get overlay status (useful for polling)
  - Add `sandbox.filesystem.overlay.destroy(id)` to delete overlays
  - Overlays symlink template files for instant access, then copy heavy directories in background

## 1.12.1

### Patch Changes

- 4decff7: feat: Add @computesdk/gateway package and remove mode system

  - New `@computesdk/gateway` package with Railway infrastructure provider for gateway server use
  - New `defineInfraProvider()` factory for infrastructure-only providers
  - New `defineCompute()` factory for user-facing gateway routing
  - Simplified `@computesdk/railway` from ~270 lines to ~55 lines (routes through gateway)
  - Removed mode system (`ProviderMode`, `BaseProviderConfig`, `defaultMode`)
  - Configurable Docker image with `computesdk/compute:latest` default
  - Export `ExplicitComputeConfig` type from computesdk

## 1.12.0

### Minor Changes

- fdda069: Add supervisor/daemon capabilities to server service

  - Add restart policies: `never`, `on-failure`, `always`
  - Add graceful shutdown with configurable timeout (SIGTERM → wait → SIGKILL)
  - Add inline environment variables support
  - Add process monitoring with `restart_count` and `exit_code` tracking
  - Expose server namespace in workbench REPL for testing

## 1.11.1

### Patch Changes

- 7c8d968: ## Handle `status: "creating"` in `find()` and `findOrCreate()`

  Added polling support for the gateway's new sandbox lifecycle status tracking. When a sandbox is being created by a concurrent request, the gateway now returns `status: "creating"` instead of creating a duplicate sandbox.

  The SDK now polls with exponential backoff (500ms → 2s, 1.5x factor) until the sandbox becomes ready or times out after 60 seconds.

  This is the client-side companion to computesdk/edge#97.

## 1.11.0

### Minor Changes

- 40d66fc: ## Streaming Output Support for `runCommand()`

  Added `onStdout` and `onStderr` callback options to `sandbox.runCommand()` for real-time output streaming:

  ```typescript
  await sandbox.runCommand("npm install", {
    onStdout: (data) => process.stdout.write(data),
    onStderr: (data) => process.stderr.write(data),
  });
  ```

  ### Streaming Modes

  | `background` | callbacks             | Behavior                           |
  | ------------ | --------------------- | ---------------------------------- |
  | `false`      | none                  | Wait for completion, return result |
  | `true`       | none                  | Return immediately                 |
  | `false`      | `onStdout`/`onStderr` | Stream output, wait for completion |
  | `true`       | `onStdout`/`onStderr` | Stream output, return immediately  |

  ### Two-Phase Streaming Flow

  Implemented a two-phase streaming protocol to prevent race conditions with fast commands:

  1. `POST /run/command` with `stream: true` returns a pending command with `cmd_id` and `channel`
  2. SDK subscribes to the channel via WebSocket
  3. SDK sends `command:start` to trigger execution
  4. Server broadcasts `command:stdout`, `command:stderr`, `command:exit` events

  This ensures the SDK is subscribed before the command runs.

  ## `sandbox.destroy()` Fix

  Fixed `sandbox.destroy()` to actually destroy the sandbox via the gateway API, not just disconnect the WebSocket.

  ## Provider Compatibility Tests

  Added comprehensive provider compatibility test suite that validates SDK functionality across providers (e2b, vercel, daytona, modal). Tests cover:

  - Sandbox lifecycle (create, connect, destroy)
  - File operations (read, write, exists, remove, mkdir, readdir)
  - Command execution (with cwd, env, background, streaming)
  - PTY terminals (create, write, output streaming, destroy)
  - Exec terminals (execute commands with result tracking)
  - URL generation for different ports

  ## CI Integration

  Added SDK integration test job to CI workflow that runs provider compatibility tests against e2b and vercel providers on PRs and main branch pushes.

  ## Workbench Improvements

  - Added SDK debugging documentation to README with examples for reproducing test failures
  - Added verbose mode for WebSocket debugging
  - Improved terminal and filesystem commands
  - Added `cd` command support

### Patch Changes

- Updated dependencies [40d66fc]
  - @computesdk/cmd@0.4.1

## 1.10.3

### Patch Changes

- Updated dependencies [6b0c820]
  - @computesdk/cmd@0.4.0

## 1.10.2

### Patch Changes

- 07e0953: Add setConfig() method, remove runtime parameter, UI package, and web framework examples

  **Breaking Changes:**

  - Removed `runtime` parameter from gateway's `CreateSandboxOptions` - runtime is determined by the provider, not specified at creation time
  - Removed `handleComputeRequest` and related web framework integration exports (no longer needed)
  - Removed `@computesdk/ui` package (built for pre-gateway architecture, will be redesigned for gateway)
  - Removed web framework examples (Next.js, Nuxt, SvelteKit, Remix, Astro) - will be rebuilt for gateway architecture
  - Use `sandbox.runCode(code, runtime)` to specify which runtime to use for execution

  **New Features:**

  - Added `compute.setConfig()` method for explicit configuration
  - Updated error messages to reference `setConfig()` instead of callable pattern

  **Two Ways to Use ComputeSDK:**

  1. **Using ComputeSDK** (recommended):

     - `import { compute } from 'computesdk'`
     - Zero-config with environment variables or explicit `compute.setConfig()`
     - Works with all providers through unified interface

  2. **Using providers directly** (advanced):
     - `import { e2b } from '@computesdk/e2b'`
     - Use provider SDKs directly without ComputeSDK wrapper
     - Useful for local providers (Docker) or provider-specific features

  **Runtime Selection:**
  Runtime is no longer specified at sandbox creation. Instead, specify it when executing code:

  - `sandbox.runCode(pythonCode, 'python')` - Execute Python code
  - `sandbox.runCode(nodeCode, 'node')` - Execute Node.js code

  **Updated Examples:**
  All provider examples now demonstrate **using ComputeSDK**:

  - e2b-example.ts - Using ComputeSDK with E2B provider
  - modal-example.ts - Using ComputeSDK with Modal provider
  - daytona-example.ts - Using ComputeSDK with Daytona provider
  - docker-example.ts - Using Docker provider directly (local, no gateway)
  - runloop-example.ts - Using ComputeSDK with Runloop provider
  - codesandbox-example.ts - Using ComputeSDK with CodeSandbox provider
  - blaxel-example.ts - Using ComputeSDK with Blaxel provider
  - vercel-example.ts - Using ComputeSDK with Vercel provider

  **Example Usage:**

  ```typescript
  // Using ComputeSDK with setConfig (recommended)
  import { compute } from "computesdk";
  compute.setConfig({
    provider: "e2b",
    apiKey: "computesdk_xxx",
    e2b: { apiKey: "e2b_xxx" },
  });
  const sandbox = await compute.sandbox.create();

  // Using ComputeSDK with zero-config (auto-detection)
  // Just set COMPUTESDK_API_KEY and E2B_API_KEY environment variables
  import { compute } from "computesdk";
  const sandbox = await compute.sandbox.create();

  // Using Docker provider directly (for local providers)
  import { docker } from "@computesdk/docker";
  const compute = docker({ image: { name: "python:3.11" } });
  const sandbox = await compute.sandbox.create();
  ```

## 1.10.1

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

## 1.10.0

### Minor Changes

- 38caad9: Update gateway provider to use plural `/v1/sandboxes` endpoints for REST consistency

  - `POST /v1/sandboxes` - Create a new sandbox
  - `GET /v1/sandboxes/:id` - Get sandbox info
  - `DELETE /v1/sandboxes/:id` - Destroy sandbox
  - `POST /v1/sandboxes/:id/extend` - Extend sandbox expiration
  - `POST /v1/sandboxes/find-or-create` - Find or create by namespace/name
  - `POST /v1/sandboxes/find` - Find by namespace/name

  **Breaking Change:** Requires gateway version with plural endpoints (computesdk/edge#80)

- f2d4273: Add named sandbox support, extend timeout functionality, and child sandbox REPL access

  ## Named Sandboxes

  Sandboxes can now be referenced by stable (namespace, name) identifiers instead of just provider-generated UUIDs.

  **New Methods:**

  - `compute.sandbox.findOrCreate({ name, namespace?, timeout? })` - Find existing or create new sandbox by (namespace, name)
  - `compute.sandbox.find({ name, namespace? })` - Find existing sandbox without creating

  **Example:**

  ```typescript
  // First call - creates new sandbox
  const sandbox1 = await compute.sandbox.findOrCreate({
    name: "my-app",
    namespace: "user-123",
  });

  // Later call - returns same sandbox
  const sandbox2 = await compute.sandbox.findOrCreate({
    name: "my-app",
    namespace: "user-123",
  });
  // sandbox1.sandboxId === sandbox2.sandboxId
  ```

  **Features:**

  - Namespace-based isolation (different namespaces = different sandboxes)
  - Default namespace of "default" when not specified
  - Automatic stale mapping cleanup
  - Works with gateway provider

  ## Extend Timeout

  You can now extend the timeout/expiration of an existing sandbox to keep it alive longer:

  **New Method:**

  - `compute.sandbox.extendTimeout(sandboxId, options?)` - Extend sandbox timeout

  **Example:**

  ```typescript
  // Extend timeout by default 15 minutes
  await compute.sandbox.extendTimeout("sandbox-123");

  // Extend timeout by custom duration (30 minutes)
  await compute.sandbox.extendTimeout("sandbox-123", {
    duration: 30 * 60 * 1000,
  });

  // Useful with named sandboxes
  const sandbox = await compute.sandbox.findOrCreate({
    name: "long-running-task",
    namespace: "user-alice",
  });

  // Extend timeout before it expires
  await compute.sandbox.extendTimeout(sandbox.sandboxId, {
    duration: 60 * 60 * 1000, // 1 hour
  });
  ```

  **Features:**

  - Default extension duration is 15 minutes (900000ms)
  - Only available with gateway provider
  - Gateway endpoint: `POST /v1/sandbox/:id/extend`

  ## Named Sandboxes in Workbench

  The workbench REPL now supports creating and managing named sandboxes:

  **New REPL Methods:**

  - `create({ name?, namespace?, ...options })` - Create sandbox with optional name/namespace
  - `findOrCreate({ name, namespace?, ...options })` - Find or create named sandbox
  - `find({ name, namespace? })` - Find existing named sandbox

  **Example (in workbench REPL):**

  ```javascript
  // Create sandbox with name and namespace (no await needed)
  const sandbox = create({ name: "my-app", namespace: "user-123" });

  // Find or create named sandbox
  const sandbox = findOrCreate({ name: "my-app", namespace: "user-123" });

  // Find existing sandbox
  const existing = find({ name: "my-app", namespace: "user-123" });
  ```

  **Features:**

  - Gateway mode only (use `mode gateway` to enable)
  - Promises are auto-awaited (no need for `await` keyword)
  - Auto-completion support
  - Documented in help command

  ## Child Sandboxes in Workbench

  The workbench REPL now exposes child sandbox operations:

  **New REPL Methods:**

  - `child.create()` - Create a child sandbox
  - `child.list()` - List all child sandboxes
  - `child.retrieve(subdomain)` - Get info about a specific child
  - `child.destroy(subdomain, options?)` - Delete a child sandbox

  **Example (in workbench REPL):**

  ```javascript
  // Create a child sandbox (no await needed - promises are auto-awaited)
  const child = child.create();
  console.log(child.url); // https://sandbox-12345.sandbox.computesdk.com

  // List all children
  const children = child.list();

  // Delete a child
  child.destroy("sandbox-12345", { deleteFiles: true });
  ```

  **Features:**

  - Gateway mode only (use `mode gateway` to enable)
  - Works similar to `filesystem` namespace in REPL
  - Promises are auto-awaited (no need for `await` keyword)
  - Auto-completion support
  - Documented in help command

## 1.9.6

### Patch Changes

- 251f324: Adding in support for many gateway providers

## 1.9.5

### Patch Changes

- b027cd9: Updating gateway versioning + install and setup
- Updated dependencies [b027cd9]
  - @computesdk/cmd@0.3.1
  - @computesdk/client@0.4.2

## 1.9.4

### Patch Changes

- Updated dependencies [729c9b1]
  - @computesdk/cmd@0.3.0
  - @computesdk/client@0.4.1

## 1.9.3

### Patch Changes

- f38470d: Fix getInstance() typing when using createCompute() with direct providers

  Fixed a type inference issue where `sandbox.getInstance()` returned `unknown` instead of the provider's native sandbox type when using `createCompute()` with a direct provider (e.g., E2B, Modal).

  The issue was caused by a forward declaration of the `Provider` interface in `sandbox.ts` that shadowed the real `Provider` interface from `provider.ts`, preventing proper type extraction.

  **Before:**

  ```typescript
  const provider = e2b({ apiKey: "key" });
  const compute = createCompute({ defaultProvider: provider });
  const sandbox = await compute.sandbox.create();
  const instance = sandbox.getInstance(); // Type: unknown ❌
  ```

  **After:**

  ```typescript
  const provider = e2b({ apiKey: "key" });
  const compute = createCompute({ defaultProvider: provider });
  const sandbox = await compute.sandbox.create();
  const instance = sandbox.getInstance(); // Type: E2BSandbox ✅
  const id = instance.sandboxId; // Works! ✅
  ```

- f38470d: Update homepage URL to www.computesdk.com

## 1.9.1

### Patch Changes

- 1ac5ad2: adding in mode to types

## 1.9.0

### Minor Changes

- 8002931: Adding in support for ClientSandbox to all packages

### Patch Changes

- Updated dependencies [8002931]
  - @computesdk/cmd@0.2.0
  - @computesdk/client@0.4.0

## 1.8.8

### Patch Changes

- a146b97: Adding in proper background command via background: true

## 1.8.7

### Patch Changes

- 04ffecf: Minor refactoring

## 1.8.6

### Patch Changes

- 51b9259: Adding support for Compute CLI
- Updated dependencies [51b9259]
  - @computesdk/client@0.3.5

## 1.8.5

### Patch Changes

- f0eef79: moving to access token
- f0eef79: Adding enhanced sandbox
- f0eef79: Waiting for a health server
- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
  - @computesdk/client@0.3.4

## 1.8.4

### Patch Changes

- 11a3b8c: moving to access token
- 11a3b8c: Adding enhanced sandbox
- Updated dependencies [11a3b8c]
- Updated dependencies [11a3b8c]
  - @computesdk/client@0.3.3

## 1.8.3

### Patch Changes

- 483c700: Adding enhanced sandbox
- Updated dependencies [483c700]
  - @computesdk/client@0.3.2

## 1.8.2

### Patch Changes

- 66d50b9: update jwt token variable to match license server json

## 1.8.1

### Patch Changes

- Updated dependencies [3ebbbc2]
  - @computesdk/client@0.3.1

## 1.8.0

### Minor Changes

- 99b807c: Integrating packages w/ @computesdk/client

### Patch Changes

- Updated dependencies [99b807c]
  - @computesdk/client@0.3.0

## 1.7.6

### Patch Changes

- Updated dependencies [6296b62]
  - @computesdk/client@0.2.6

## 1.7.5

### Patch Changes

- Updated dependencies [97e01e2]
  - @computesdk/client@0.2.5

## 1.7.4

### Patch Changes

- Updated dependencies [356f7ab]
  - @computesdk/client@0.2.4

## 1.7.3

### Patch Changes

- Updated dependencies [7d21636]
  - @computesdk/client@0.2.3

## 1.7.2

### Patch Changes

- Updated dependencies [9e239be]
  - @computesdk/client@0.2.2

## 1.7.1

### Patch Changes

- Updated dependencies [567f763]
  - @computesdk/client@0.2.1

## 1.7.0

### Minor Changes

- 763a9a7: Fix getInstance() typing to return provider-specific sandbox types

  The `getInstance()` method now returns properly typed provider instances instead of the generic `Sandbox` type. This enables full TypeScript intellisense and type safety when working with provider-specific methods and properties.

  **Before:**

  ```typescript
  const instance = sandbox.getInstance(); // Returns generic Sandbox
  // No intellisense for E2B-specific methods
  ```

  **After:**

  ```typescript
  const compute = createCompute({
    defaultProvider: e2b({ apiKey: "your-key" }),
  });

  const sandbox = await compute.sandbox.create();
  const instance = sandbox.getInstance(); // Returns properly typed E2B Sandbox
  // Full intellisense: instance.sandboxId, instance.commands, instance.files, etc.
  ```

  This change uses a phantom type approach (`__sandboxType`) to preserve type information through the provider chain, enabling TypeScript to correctly infer the native sandbox type.

## 1.6.0

### Minor Changes

- 19e4fe6: Add createCompute() function with proper getInstance() typing

  - Add new createCompute() function that preserves provider type information
  - Fix getInstance() returning 'any' type when using default provider configuration
  - Add TypedComputeAPI interface for type-safe compute operations
  - Maintain full backward compatibility with existing compute singleton

  Usage:

  ```typescript
  import { createCompute } from "computesdk";
  import { e2b } from "@computesdk/e2b";

  const compute = createCompute({
    defaultProvider: e2b({ apiKey: "your-key" }),
  });

  const sandbox = await compute.sandbox.create();
  const instance = sandbox.getInstance(); // ✅ Properly typed!
  ```

## 1.5.0

### Minor Changes

- ede314a: Improve getInstance() type inference with generic setConfig. When using setConfig with a defaultProvider, getInstance() now returns the properly typed native provider instance instead of 'any', enabling full type safety and autocomplete for provider-specific APIs.

## 1.4.0

### Minor Changes

- 3b23385: swtiching to core e2b package (whoops)

## 1.3.1

### Patch Changes

- be556c2: Fix getInstance() type inference to eliminate need for manual type casting

  Previously, `getInstance()` required explicit type parameters even when providers implemented typed methods:

  ```typescript
  // Before (required manual casting)
  await sandbox.getInstance<E2BSandbox>().setTimeout(minDurationMs);
  ```

  Now type inference works automatically:

  ```typescript
  // After (automatic type inference)
  await sandbox.getInstance().setTimeout(minDurationMs);
  ```

  **Technical Details:**

  - Fixed factory's `getInstance()` method to use proper generic constraints
  - Updated Sandbox interface with function overloads for better type inference
  - Preserved backward compatibility with explicit type parameters
  - Added comprehensive test coverage for type inference scenarios

  **Root Cause:**
  The factory was casting provider-specific types through `unknown`, breaking TypeScript's type inference chain.

  **Solution:**

  - Constrained generic `T` to extend `TSandbox` for safe casting
  - Added overloaded signatures to support both implicit and explicit typing
  - Removed unnecessary `unknown` type casting that broke inference

## 1.3.0

### Minor Changes

- fdb1271: Releasing sandbox instances via getInstance method

## 1.2.0

### Minor Changes

- 1fa3690: Adding instance typing
- 485f706: adding in getInstance w/ typing
- 2b537df: improving standard methods on provider

### Patch Changes

- 8d807e6: Updating meta

## 1.1.0

### Minor Changes

- d3ec023: improving core SDK to use provider factory methods
- df4df20: improvement: no longer shall we require an empty param on the creating of a sandbox. No longer shall it be required i say.
- 1302a77: feat: initial release
- a81d748: Updating README and examples for core package

## 1.0.0

### Major Changes

- Initial public release of ComputeSDK with production-ready providers:

  - **E2B Provider**: Full E2B Code Interpreter integration with comprehensive error handling, environment validation, and complete documentation
  - **Vercel Provider**: Vercel Sandbox API integration supporting Node.js and Python runtimes with team/project management
  - **Daytona Provider**: Daytona workspace integration with full filesystem support and development environment capabilities
  - **Core SDK**: Unified API for sandbox management, auto-detection, and extensible provider system

  Features:

  - TypeScript support with full type definitions
  - Comprehensive error handling and validation
  - Auto-detection of available providers
  - Support for Python and Node.js runtimes
  - Production-ready implementations with real provider APIs
  - Extensive documentation and examples

  This release marks the first stable version ready for production use.

### Patch Changes

- Updated dependencies
  - @computesdk/e2b@1.0.0
  - @computesdk/vercel@1.0.0
  - @computesdk/daytona@1.0.0
