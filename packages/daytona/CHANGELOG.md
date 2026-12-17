# @computesdk/daytona

## 1.7.82

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.7.81

### Patch Changes

- dc98d11: Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.7.80

### Patch Changes

- 6bbe60d: Add `extendLifetime` to the Daytona v2 and v0 providers: it resets the sandbox deadline to the given time from now. `daytona-v0` now declares that its sandboxes have no deadline unless created with a `timeout`.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.7.79

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.7.78

### Patch Changes

- 1e8149c: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1187.0 -> 3.1189.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1187.0 -> 3.1189.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1187.0 -> 3.1189.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1187.0 -> 3.1189.0
  - @computesdk/boat: `@boatdev/sdk` ^1.16.1 -> ^1.16.2
  - @computesdk/browserbase: `@browserbasehq/sdk` ^2.30.0 -> ^2.31.0
  - @computesdk/browseruse: `browser-use-sdk` ^3.12.1 -> ^3.15.0
  - @computesdk/codewire: `@codewire/sdk` ^0.2.0 -> ^0.2.1
  - @computesdk/daytona: `@daytona/sdk` ^2.10.0 -> ^2.12.0
  - @computesdk/gravixlayer: `gravixlayer` ^0.1.65 -> ^0.1.66
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.8 -> ^0.6.20
  - @computesdk/lightning: `@lightningai/sdk` ^2026.12.2 -> ^2026.12.10
  - @computesdk/miosa: `@miosa/sdk` ^3.14.0 -> ^3.17.0
  - @computesdk/railway: `railway` ^3.20.3 -> ^3.22.0
  - @computesdk/runtime: `withruntime` ^1.6.0 -> ^1.14.3
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.970 -> 1.0.1001

## 1.7.77

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.7.76

### Patch Changes

- 19e91d7: Stop refusing sizes over a plan or account limit; the SDK now refuses only what a provider can never run.

  - Daytona: `xs` and `3xl` request a disk like the other sizes (5× RAM): `xs` 5 GiB (v2 and v0), `3xl` 320 GiB. v2 and v0 drop their assumed CPU/RAM caps (Daytona sets per-sandbox limits per organization), so v0 now supports `xl`–`3xl`, sent without a disk so Daytona uses its default.
  - Railway: `2xl` and `3xl` are supported; the size maximum is per plan, with Enterprise set per agreement.

## 1.7.75

### Patch Changes

- 6329d59: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1186.0 -> 3.1187.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1186.0 -> 3.1187.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1186.0 -> 3.1187.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1186.0 -> 3.1187.0
  - @computesdk/boat: `@boatdev/sdk` ^1.16.0 -> ^1.16.1
  - @computesdk/daytona: `@daytona/sdk` ^2.9.0 -> ^2.10.0
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.6 -> ^0.6.8
  - @computesdk/r2: `@tigrisdata/storage` ^3.26.0 -> ^3.27.0
  - @computesdk/render: `@renderinc/sdk` ^1.14.0 -> ^1.15.0
  - @computesdk/runtime: `withruntime` ^1.4.0 -> ^1.6.0
  - @computesdk/s3: `@tigrisdata/storage` ^3.26.0 -> ^3.27.0
  - @computesdk/tenki: `@luxorai/sandbox` ^1.10.0 -> ^1.11.0
  - @computesdk/tigris: `@tigrisdata/storage` ^3.26.0 -> ^3.27.0
  - @computesdk/upstash: `@upstash/box` ^0.8.2 -> ^0.8.3

- c0cfb8f: Report each provider's published disk in `sizing.resolved.diskMiB`: CodeSandbox 20 GB per VM, Promigence's per-tier disk, Boat's per-type disk, Agent37's default disk per shape, Daytona's 3 GiB default where no disk is requested, Luxor's 5 GiB default root disk, and Uno's configured default disk for xs, 2xl and 3xl.

## 1.7.74

### Patch Changes

- d6a8a47: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1185.0 -> 3.1186.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1185.0 -> 3.1186.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1185.0 -> 3.1186.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1185.0 -> 3.1186.0
  - @computesdk/boat: `@boatdev/sdk` ^1.15.1 -> ^1.16.0
  - @computesdk/daytona: `@daytona/sdk` ^2.8.0 -> ^2.9.0
  - @computesdk/gravixlayer: `gravixlayer` ^0.1.62 -> ^0.1.65
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.0 -> ^0.6.6
  - @computesdk/miosa: `@miosa/sdk` ^3.13.0 -> ^3.14.0
  - @computesdk/render: `@renderinc/sdk` ^1.13.0 -> ^1.14.0
  - @computesdk/runtime: `withruntime` ^1.2.0 -> ^1.4.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.941 -> 1.0.970
  - @computesdk/upstash: `@upstash/box` ^0.8.1 -> ^0.8.2

## 1.7.73

### Patch Changes

- 2df943e: Fix Daytona disk sizes: `daytonaV0` `lg` requests 20 GiB (v0 rejects more than 20 GB per sandbox), and `daytona` `xl`/`2xl` now request 80/160 GiB so they pass a minimum-disk routing rule.

## 1.7.72

### Patch Changes

- ea12174: `daytonaV0` keeps a command's trailing newline in `stdout` instead of stripping it.

## 1.7.71

### Patch Changes

- 01a8026: Add `daytonaV0` (provider name `daytona-v0`): sandboxes on Daytona's v0 platform through the v0 client bundled in `@daytona/sdk` 2.x, alongside `daytona` on v2. The same Daytona API key works for both, so a caller can fall back to v0 when v2 has no capacity.
- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.7.70

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.7.69

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.7.68

### Patch Changes

- 15031d3: Refuse an `entrypoint` create option that is not a non-empty array of strings, instead of spreading a string into single characters or setting an empty entrypoint.

## 1.7.67

### Patch Changes

- e82afa5: Accept an `entrypoint` create option that replaces a registry image's entrypoint on an image boot (e.g. `['sleep', 'infinity']`). Booting `docker:27-dind` with its own entrypoint makes the ComputeSDK Actions bring-up command fail on Daytona v2 with `CURSOR_EXPIRED`; with `sleep infinity` it passes.
- 655484d: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1181.0 -> 3.1184.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1181.0 -> 3.1184.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1181.0 -> 3.1184.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1181.0 -> 3.1184.0
  - @computesdk/boat: `@boatdev/sdk` ^1.14.1 -> ^1.15.0
  - @computesdk/browserbase: `@browserbasehq/sdk` ^2.29.0 -> ^2.30.0
  - @computesdk/daytona: `@daytona/sdk` ^2.4.0 -> ^2.8.0
  - @computesdk/gravixlayer: `gravixlayer` 0.1.57 -> 0.1.59
  - @computesdk/lightning: `@lightningai/sdk` ^2026.11.20 -> ^2026.12.2
  - @computesdk/miosa: `@miosa/sdk` ^3.9.0 -> ^3.11.0
  - @computesdk/novita: `novita-sandbox` ^2.1.5 -> ^2.1.6
  - @computesdk/promigence: `@promigence/sdk` 0.1.0-beta.26 -> 0.1.0-beta.27
  - @computesdk/railway: `railway` ^3.19.1 -> ^3.20.3
  - @computesdk/render: `@renderinc/sdk` ^1.11.0 -> ^1.13.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.721 -> 1.0.840
  - @computesdk/tenki: `@luxorai/sandbox` ^1.6.0 -> ^1.9.0

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.7.66

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.7.65

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.7.64

### Patch Changes

- 5aed93e: `create` reports a provisioning failure when Daytona has not started a new sandbox by the end of the create wait, instead of returning a sandbox whose commands fail with `404 unknown sandbox`. Anonymous creates attempt cleanup; named or keyed requests never delete a sandbox they may have reused.

## 1.7.63

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.7.62

### Patch Changes

- 24f990a: Move the Daytona provider to `@daytona/sdk` 2.4 and the Daytona v2 platform API. Templates map to v2 images, snapshots to v2 memory+disk snapshots, and a registry `image` boots through a v2 registry build. Sandboxes are created `persistent` so pause/resume keeps memory and processes; `ephemeral: true` or mounted volumes create a non-persistent sandbox, which cannot pause. `timeout` sets the v2 sandbox lifetime, command timeouts are enforced in the sandbox, and relative file paths resolve against the working directory.

## 1.7.61

### Patch Changes

- b9a5708: Add standard US regions (`us`, `us-east`, `us-central`, `us-south`, `us-west`) as an opt-in `regionClass` create option (one area or an ordered list; a preference unless `regionMode: 'only'`), with `provider.regions` placement declarations for Vercel, Blaxel, Modal, Daytona, Agent37, Archil, E2B and Styne. The hosted platform provider forwards `regionClass` and `regionMode`.
- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.7.60

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.7.59

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.7.58

### Patch Changes

- 056bbef: Support `sizeClass` on Daytona: `xs`, `sm`, `md` and `lg` boot an image with the exact standard CPU/RAM (plus the platform disk for `sm`–`lg`); `xl` and larger are refused above Daytona's 4 vCPU / 8 GiB sandbox limit. Add the `sizeImage` config option.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.7.57

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.7.56

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.7.55

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.7.54

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.7.53

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.7.52

### Patch Changes

- 1904e82: Daytona instances expose `pause()`/`resume()` (stop/start: the rootfs survives, processes do not), and `snapshot.capabilities` declares rootfs filesystem snapshots that leave the source running. Snapshot creation waits up to 15 minutes.
- 1904e82: Use Daytona's native file API (upload/download/list/delete) for `filesystem`, pass `env`/`cwd` through `executeCommand`'s native fields, and run the shared provider conformance suite live.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.7.51

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.7.50

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.7.49

### Patch Changes

- f062b5d: Restore native `volumes` passthrough in `create()`. The unified-volume surface made `options.volumes` mean `VolumeMount[]` on every provider, which silently mangled provider-native volume specs callers were already passing: entries without a `volume` key resolved `name`/`volumeId` to `undefined`, so e.g. blaxel's `{name, type, sizeMb, mountPath}` hit the wire as `{"mountPath":"/","type":"persistent"}` and failed validation (`Volume binding 'name' and 'mountPath' must be strings`). Modal's native `volumes` dict was dropped entirely.

  `volumes` is now treated as unified mounts only when it is a non-empty array where every entry carries `volume` (new `isUnifiedVolumeMounts` guard in `@computesdk/provider`). Anything else stays in provider options and reaches the provider untouched, restoring the pre-unified passthrough.

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.7.48

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.7.47

### Patch Changes

- b3697ec: fix(daytona): 'creating' is a second transitional volume state — wait until ready|error, not just past pending_create (soak-3 regression)

## 1.7.46

### Patch Changes

- 4930f49: fix(volumes): soak-2 — settle-wrap attach + create-time mounts, daytona ready-wait, microsandbox named(), miosa computer-only error

  - factory: `attachVolume` and `create({volumes})` run inside `withVolumeSettle` — re-attaching a volume right after `destroy()` raced the provider's async unmount (blaxel "already attached", tenki `SYNC_PENDING`); the settle window absorbs it for every provider at once.
  - daytona: `volume.create` returns a ready handle and `volume.delete` waits out `pending_create` — both operations reject the transitional state.
  - microsandbox: mount via `named()` — the backend rejects the `ensure-exists` inline-create option on sandbox create.
  - miosa: `attachVolume`/`detachVolume` throw a clear "volumes attach to computers, not sandboxes" error when the record carries no `computer_id`, instead of POSTing an id that always 404s.

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.7.45

### Patch Changes

- cbabd5a: Export `errorText` from `@computesdk/provider` and use it in daytona's `resolveDaytonaVolume` — object-shaped errors like `{status: 404}` now match the not-found check instead of rethrowing, so id lookups still fall back to the list scan.
- a3de4ae: Volume soak fixes: `withVolumeSettle` retries volume delete while the provider reports it still attached (sandbox.destroy() returns before the control plane unmounts); daytona volume get/delete resolve by id or name (`volume.get` is name-keyed); miosa create defaults size_bytes to 1 GiB (missing field 422s); sandbox0 create sends the explicit s0fs/RWO request.
- 2c5eb0c: Volume review fixes: `withVolumeSettle` reads attachment errors off plain API error objects (providers throw `{error: "..."}` as often as Errors, which stringified to `[object Object]` and skipped the settle retry); daytona `resolveDaytonaVolume` only falls back to an id scan on a real not-found — other `volume.get` failures (auth, 5xx) propagate instead of silently making delete a no-op.
- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.7.44

### Patch Changes

- 1b639da: Add a unified persistent-volume surface: `CreateInstanceOptions.volumes` (create-time mounts), `compute.volume.create/get/list/delete` with multi-provider routing, and `instance.attachVolume`/`detachVolume` where the provider exposes runtime attach. Provider plumbing maps the unified `VolumeMount[]` onto each native wire shape (daytona `volumes[]`, e2b `volumeMounts`, modal `volumes` map, vercel `mounts`, namespace `volumes[]` with `persistency_kind`, northflank `volumesToAttach`, sandbox0 claim `mounts`, tenki `CreateOptions.volumes`, novita `volumeMounts`, createos `disks` attachments, plus volume managers for blaxel, declaw, beam, microsandbox, miosa).
- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.7.43

### Patch Changes

- 8faaa66: Fix `snapshot.create` calling `daytona.snapshot.create({ workspaceId, name })` — that API registers a declarative snapshot from an `Image` definition, so the call crashed with `Cannot read properties of undefined (reading 'contextList')`. It now captures the running sandbox's filesystem via the stable `Sandbox.createSnapshot(name)` and returns the snapshot name as its id, which `sandbox.create({ snapshotId: name })` restores. Bumps `@daytonaio/sdk` to `^0.224.0` where `createSnapshot` is stable. Also fix `snapshot.list`/`template.list` returning Daytona's paginated `{ items, total, ... }` object where the framework expects an array — they now return the mapped `items`.
- f08bfc4: Follow-up to the runCommand semantics fixes:

  - **daytona**: the stderr-separator wrapper always exited 0, collapsing the real exit code — the real code is now emitted in-band and parsed back out.
  - **beam**: `exec({wait: true})` blocks server-side until the command finishes, so the timeout timer started too late. The adapter now launches with `wait: false` when a timeout is requested, starts the deadline clock before the launch call, clears the timer once the process exits, and reports exit code 124 on timeout instead of 0.
  - **daytona, codesandbox**: in-band delimiters are now unique per call so command output containing the marker text can't mask the real delimiter.

- 0c30a8f: Fix `runCommand` contract violations found by the sandbox CI capabilities benchmark:

  - **Timeout dropped**: modal, vercel, declaw, and tensorlake never forwarded `options.timeout` to the underlying SDK (`timeoutMs`/`timeout` fields). Beam has no native timeout option, so the adapter now kills the process when the deadline passes.
  - **Merged stdout/stderr**: daytona, codesandbox, and sprites only expose one combined output stream; the adapters now redirect stderr to a temp file and parse it back behind a delimiter so `stderr` is populated correctly. Upstash already returns `stderr` — the adapter now forwards it.
  - **Exit code collapsed**: codesandbox hardcoded `exitCode: 0`; it now captures the real exit code in-band.

## 1.7.42

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 1.7.41

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 1.7.40

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 1.7.39

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 1.7.38

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 1.7.37

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 1.7.36

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 1.7.35

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 1.7.34

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 1.7.33

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 1.7.32

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 1.7.31

### Patch Changes

- f89e63e: Upgrade `@daytonaio/sdk` to `^0.192.0` and migrate off the deprecated offset-based sandbox pagination (the `page` param and `/api/sandbox/paginated` endpoint, retired by Daytona on 2026-07-02). `sandbox.list()` now consumes the auto-paginating async iterator returned by `daytona.list()`, and the snapshot/template methods use the renamed `daytona.snapshot` accessor.

## 1.7.30

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - @computesdk/provider@2.1.3

## 1.7.29

### Patch Changes

- computesdk@4.1.2
- @computesdk/provider@2.1.2

## 1.7.28

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1
  - @computesdk/provider@2.1.1

## 1.7.27

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0
  - @computesdk/provider@2.1.0

## 1.7.26

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0
  - @computesdk/provider@2.0.0

## 1.7.25

### Patch Changes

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

- Updated dependencies [3ef4817]
- Updated dependencies [371f667]
  - @computesdk/provider@1.4.0
  - computesdk@3.0.0

## 1.7.24

### Patch Changes

- Updated dependencies [a321f01]
  - computesdk@2.6.0
  - @computesdk/provider@1.3.0

## 1.7.23

### Patch Changes

- 7c53d28: Add `buildShellCommand` utility to unify shell command building across providers

  Centralizes cwd/env handling into a single `buildShellCommand` function in
  `@computesdk/provider`, fixing bugs where env vars didn't work with cwd set
  (docker, sprites, hopx) and where values weren't properly quoted (namespace,
  sprites, hopx). All shell-based providers now use the shared utility.

- Updated dependencies [7c53d28]
  - @computesdk/provider@1.2.0

## 1.7.22

### Patch Changes

- Updated dependencies [3e6a91a]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.7.22

### Patch Changes

- Updated dependencies [9a312d2]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.7.22

### Patch Changes

- Updated dependencies [b34d97f]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.7.21

### Patch Changes

- Updated dependencies [45f918b]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 1.7.21

### Patch Changes

- Updated dependencies [0b97465]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 1.7.20

### Patch Changes

- Updated dependencies [5f1b08f]
  - computesdk@2.5.2
  - @computesdk/provider@1.0.32

## 1.7.17

### Patch Changes

- Updated dependencies [3c4e595]
  - computesdk@2.4.0
  - @computesdk/provider@1.0.29

## 1.7.16

### Patch Changes

- Updated dependencies [d49d036]
  - computesdk@2.3.0
  - @computesdk/provider@1.0.28

## 1.7.15

### Patch Changes

- f0bf381: Update packages for direct providers, fix runloop keep_alive default, and update daytona list method

## 1.7.14

### Patch Changes

- Updated dependencies [5b010a3]
  - computesdk@2.2.1
  - @computesdk/provider@1.0.27

## 1.7.13

### Patch Changes

- Updated dependencies [55b793e]
  - computesdk@2.2.0
  - @computesdk/provider@1.0.26

## 1.7.12

### Patch Changes

- Updated dependencies [a5a7f63]
  - computesdk@2.1.2
  - @computesdk/provider@1.0.25

## 1.7.11

### Patch Changes

- Updated dependencies [2c9468b]
  - computesdk@2.1.1
  - @computesdk/provider@1.0.24

## 1.7.10

### Patch Changes

- Updated dependencies [9e7e50a]
  - computesdk@2.1.0
  - @computesdk/provider@1.0.23

## 1.7.9

### Patch Changes

- Updated dependencies [e3ed89b]
  - computesdk@2.0.2
  - @computesdk/provider@1.0.22

## 1.7.8

### Patch Changes

- ca82472: Bump versions to skip burned version numbers from rollback.

## 1.7.7

### Patch Changes

- Updated dependencies [53506ed]
  - computesdk@2.0.1
  - @computesdk/provider@1.0.21

## 1.7.6

### Patch Changes

- Updated dependencies [9946e72]
  - computesdk@1.21.1
  - @computesdk/provider@1.0.20

## 1.7.5

### Patch Changes

- Updated dependencies [7ba17e1]
  - computesdk@1.21.0
  - @computesdk/provider@1.0.19

## 1.7.4

### Patch Changes

- Updated dependencies [2b30125]
- Updated dependencies [2b30125]
  - computesdk@1.20.0
  - @computesdk/provider@1.0.18

## 1.7.3

### Patch Changes

- Updated dependencies [68b5296]
  - computesdk@1.19.0
  - @computesdk/provider@1.0.17

## 1.7.2

### Patch Changes

- Updated dependencies [59147ac]
  - computesdk@1.18.2
  - @computesdk/provider@1.0.16

## 1.7.1

### Patch Changes

- Updated dependencies [688ca54]
- Updated dependencies [688ca54]
  - computesdk@1.18.1
  - @computesdk/provider@1.0.15

## 1.7.0

### Minor Changes

- c2fa3f7: refactor api request for Render provider in gateway

## 1.6.20

### Patch Changes

- Updated dependencies [128edac]
  - computesdk@1.18.0
  - @computesdk/provider@1.0.14

## 1.6.19

### Patch Changes

- Updated dependencies [79c9fc5]
  - computesdk@1.17.0
  - @computesdk/provider@1.0.13

## 1.6.18

### Patch Changes

- Updated dependencies [208a400]
  - computesdk@1.16.0
  - @computesdk/provider@1.0.12

## 1.6.17

### Patch Changes

- Updated dependencies [25341eb]
  - computesdk@1.15.0
  - @computesdk/provider@1.0.11

## 1.6.16

### Patch Changes

- Updated dependencies [0c58ba9]
  - computesdk@1.14.0
  - @computesdk/provider@1.0.10

## 1.6.15

### Patch Changes

- Updated dependencies [3333388]
  - computesdk@1.13.0
  - @computesdk/provider@1.0.9

## 1.6.14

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
  - @computesdk/provider@1.0.8
  - computesdk@1.12.1

## 1.6.13

### Patch Changes

- Updated dependencies [fdda069]
  - computesdk@1.12.0
  - @computesdk/provider@1.0.7

## 1.6.12

### Patch Changes

- Updated dependencies [7c8d968]
  - computesdk@1.11.1
  - @computesdk/provider@1.0.6

## 1.6.11

### Patch Changes

- Updated dependencies [40d66fc]
  - computesdk@1.11.0
  - @computesdk/provider@1.0.5

## 1.6.10

### Patch Changes

- computesdk@1.10.3
- @computesdk/provider@1.0.4

## 1.6.9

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

- Updated dependencies [acdc8c6]
  - @computesdk/provider@1.0.3

## 1.6.8

### Patch Changes

- Updated dependencies [07e0953]
  - computesdk@1.10.2
  - @computesdk/provider@1.0.2

## 1.6.7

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
  - @computesdk/provider@1.0.1

## 1.6.6

### Patch Changes

- Updated dependencies [38caad9]
- Updated dependencies [f2d4273]
  - computesdk@1.10.0

## 1.6.5

### Patch Changes

- Updated dependencies [251f324]
  - computesdk@1.9.6

## 1.6.4

### Patch Changes

- Updated dependencies [b027cd9]
  - computesdk@1.9.5

## 1.6.3

### Patch Changes

- computesdk@1.9.4

## 1.6.2

### Patch Changes

- Updated dependencies [f38470d]
- Updated dependencies [f38470d]
  - computesdk@1.9.3

## 1.6.1

### Patch Changes

- Updated dependencies [1ac5ad2]
  - computesdk@1.9.1

## 1.6.0

### Minor Changes

- 8002931: Adding in support for ClientSandbox to all packages

### Patch Changes

- Updated dependencies [8002931]
  - computesdk@1.9.0

## 1.5.8

### Patch Changes

- a146b97: Adding in proper background command via background: true
- Updated dependencies [a146b97]
  - computesdk@1.8.8

## 1.5.7

### Patch Changes

- Updated dependencies [04ffecf]
  - computesdk@1.8.7

## 1.5.6

### Patch Changes

- 51b9259: Adding support for Compute CLI
- Updated dependencies [51b9259]
  - computesdk@1.8.6

## 1.5.5

### Patch Changes

- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
  - computesdk@1.8.5

## 1.5.4

### Patch Changes

- Updated dependencies [11a3b8c]
- Updated dependencies [11a3b8c]
  - computesdk@1.8.4

## 1.5.3

### Patch Changes

- Updated dependencies [483c700]
  - computesdk@1.8.3

## 1.5.2

### Patch Changes

- Updated dependencies [66d50b9]
  - computesdk@1.8.2

## 1.5.1

### Patch Changes

- computesdk@1.8.1

## 1.5.0

### Minor Changes

- 99b807c: Integrating packages w/ @computesdk/client

### Patch Changes

- Updated dependencies [99b807c]
  - computesdk@1.8.0

## 1.4.6

### Patch Changes

- computesdk@1.7.6

## 1.4.5

### Patch Changes

- computesdk@1.7.5

## 1.4.4

### Patch Changes

- computesdk@1.7.4

## 1.4.3

### Patch Changes

- computesdk@1.7.3

## 1.4.2

### Patch Changes

- computesdk@1.7.2

## 1.4.1

### Patch Changes

- computesdk@1.7.1

## 1.4.0

### Minor Changes

- c9cef90: Minor bump for all packages

## 1.3.5

### Patch Changes

- Updated dependencies [763a9a7]
  - computesdk@1.7.0

## 1.3.4

### Patch Changes

- Updated dependencies [19e4fe6]
  - computesdk@1.6.0

## 1.3.3

### Patch Changes

- Updated dependencies [ede314a]
  - computesdk@1.5.0

## 1.3.2

### Patch Changes

- Updated dependencies [3b23385]
  - computesdk@1.4.0

## 1.3.1

### Patch Changes

- Updated dependencies [be556c2]
  - computesdk@1.3.1

## 1.3.0

### Minor Changes

- fdb1271: Releasing sandbox instances via getInstance method

### Patch Changes

- Updated dependencies [fdb1271]
  - computesdk@1.3.0

## 1.2.0

### Minor Changes

- 1fa3690: Adding instance typing
- 485f706: adding in getInstance w/ typing
- 2b537df: improving standard methods on provider

### Patch Changes

- Updated dependencies [1fa3690]
- Updated dependencies [485f706]
- Updated dependencies [2b537df]
- Updated dependencies [8d807e6]
  - computesdk@1.2.0

## 1.1.0

### Minor Changes

- d3ec023: improving core SDK to use provider factory methods
- 1302a77: feat: initial release

### Patch Changes

- Updated dependencies [d3ec023]
- Updated dependencies [df4df20]
- Updated dependencies [1302a77]
- Updated dependencies [a81d748]
  - computesdk@1.1.0

## 1.0.0

### Major Changes

- Initial release of Daytona provider for ComputeSDK
- Support for code execution in Daytona workspaces
- File system operations (read, write, mkdir, readdir, exists, remove)
- Command execution support
- No terminal session support (by design)

### Features

- ✅ Python and Node.js runtime support
- ✅ Configurable execution timeouts
- ✅ Error handling and provider-specific error messages
- ✅ File system abstraction layer
- ✅ Mock implementation ready for Daytona API integration
