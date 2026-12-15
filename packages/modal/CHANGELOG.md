# @computesdk/modal

## 1.9.53

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.9.52

### Patch Changes

- dc98d11: Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.9.51

### Patch Changes

- 3fb6f88: Upgrade Modal SDK from 0.11.2 to [0.12.0](https://modal.com/docs/sdk/js/releases#0120-2026-12-01).

## 1.9.50

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.9.49

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.9.48

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.9.47

### Patch Changes

- 5cd5435: Boot a Modal sandbox from the caller's `image`. `create({ image })` now loads that registry image and only falls back to `node:22` when no `image`, `templateId` or `snapshotId` is given; `image` is a provider-level option and is no longer forwarded as an unknown Modal create parameter.

## 1.9.46

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.9.45

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.9.44

### Patch Changes

- 04d3aec: Round `timeout` up to whole seconds on create and on `runCommand`. Modal rejects a `timeoutMs` that isn't a multiple of 1000, so a millisecond deadline such as `100798` used to fail before the command started.
- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.9.43

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.9.42

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.9.41

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.9.40

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.9.39

### Patch Changes

- c0afa6b: Fix Modal VM size classes to expose the requested guest vCPU count with active CPU billing.

## 1.9.38

### Patch Changes

- b9a5708: Add standard US regions (`us`, `us-east`, `us-central`, `us-south`, `us-west`) as an opt-in `regionClass` create option (one area or an ordered list; a preference unless `regionMode: 'only'`), with `provider.regions` placement declarations for Vercel, Blaxel, Modal, Daytona, Agent37, Archil, E2B and Styne. The hosted platform provider forwards `regionClass` and `regionMode`.
- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.9.37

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

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.9.36

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.9.35

### Patch Changes

- 0c5de90: Map every standard `sizeClass` (`xs` through `3xl`) to Modal's `cpu`/`cpuLimit` (physical cores, 1 core = 2 vCPUs) and `memoryMiB`/`memoryLimitMiB`, with the fixed 512 GiB sandbox disk in `resolved.diskMiB`. Conflicting native CPU/memory fields are rejected, and a VM sidecar memory reserve is `unsupported`.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.9.34

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.9.33

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.9.32

### Patch Changes

- 2a0cb82: Default Modal sandboxes to the VM runtime. GPU sandboxes still use gVisor by default, and explicit runtime selections are preserved.
- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.9.31

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.9.30

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.9.29

### Patch Changes

- 0198d58: Collect command stdout and stderr from Modal's native streams concurrently with process completion, avoiding temporary files and extra remote commands for output collection.
- 0b28544: Share the Modal client, app lookup, and image preparation across provider instances with matching connection settings. Concurrent sandbox creation reuses in-flight initialization while preserving distinct sandbox options. Bound cache retention and retry failed lookups.

## 1.9.28

### Patch Changes

- 1904e82: Look up the Modal app on first sandbox create instead of at `modal()` construction, so a missing-credentials lookup no longer surfaces as an unhandled rejection and a failed lookup is retried.
- 1904e82: Declare snapshot capabilities (whole rootfs, no memory, source keeps running), delete snapshot images on `snapshot.delete`, and run the shared snapshot conformance tests.
- 1904e82: Default image is now `node:22` (ships `node:sqlite`), `destroy()` waits for the sandbox to exit so mounted Volume writes are committed before the next mount, and `runCommand` env applies to every part of a compound command.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.9.27

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.9.26

### Patch Changes

- d4424cd: runCommand: capture output via guest files instead of streamed exec output. Provider exec transports can drop a contiguous chunk mid-stream (observed across all five providers during a CPU-bound quiet stretch) while still reporting success, silently corrupting captured stdout/stderr. Commands now redirect output to files inside the sandbox and the adapter reads them back with short-lived commands, verified against byte counts the command writes alongside. Microsandbox additionally records byte counts and re-reads through the alternate transport on a mismatch.

## 1.9.25

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.9.24

### Patch Changes

- f062b5d: Restore native `volumes` passthrough in `create()`. The unified-volume surface made `options.volumes` mean `VolumeMount[]` on every provider, which silently mangled provider-native volume specs callers were already passing: entries without a `volume` key resolved `name`/`volumeId` to `undefined`, so e.g. blaxel's `{name, type, sizeMb, mountPath}` hit the wire as `{"mountPath":"/","type":"persistent"}` and failed validation (`Volume binding 'name' and 'mountPath' must be strings`). Modal's native `volumes` dict was dropped entirely.

  `volumes` is now treated as unified mounts only when it is a non-empty array where every entry carries `volume` (new `isUnifiedVolumeMounts` guard in `@computesdk/provider`). Anything else stays in provider options and reaches the provider untouched, restoring the pre-unified passthrough.

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.9.23

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.9.22

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.9.21

### Patch Changes

- a3de4ae: Volume soak fixes: `withVolumeSettle` retries volume delete while the provider reports it still attached (sandbox.destroy() returns before the control plane unmounts); daytona volume get/delete resolve by id or name (`volume.get` is name-keyed); miosa create defaults size_bytes to 1 GiB (missing field 422s); sandbox0 create sends the explicit s0fs/RWO request.
- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.9.20

### Patch Changes

- 1b639da: Add a unified persistent-volume surface: `CreateInstanceOptions.volumes` (create-time mounts), `compute.volume.create/get/list/delete` with multi-provider routing, and `instance.attachVolume`/`detachVolume` where the provider exposes runtime attach. Provider plumbing maps the unified `VolumeMount[]` onto each native wire shape (daytona `volumes[]`, e2b `volumeMounts`, modal `volumes` map, vercel `mounts`, namespace `volumes[]` with `persistency_kind`, northflank `volumesToAttach`, sandbox0 claim `mounts`, tenki `CreateOptions.volumes`, novita `volumeMounts`, createos `disks` attachments, plus volume managers for blaxel, declaw, beam, microsandbox, miosa).
- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.9.19

### Patch Changes

- 0c30a8f: Fix `runCommand` contract violations found by the sandbox CI capabilities benchmark:

  - **Timeout dropped**: modal, vercel, declaw, and tensorlake never forwarded `options.timeout` to the underlying SDK (`timeoutMs`/`timeout` fields). Beam has no native timeout option, so the adapter now kills the process when the deadline passes.
  - **Merged stdout/stderr**: daytona, codesandbox, and sprites only expose one combined output stream; the adapters now redirect stderr to a temp file and parse it back behind a delimiter so `stderr` is populated correctly. Upstash already returns `stderr` — the adapter now forwards it.
  - **Exit code collapsed**: codesandbox hardcoded `exitCode: 0`; it now captures the real exit code in-band.

## 1.9.18

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 1.9.17

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 1.9.16

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 1.9.15

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 1.9.14

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 1.9.13

### Patch Changes

- ca3e772: Upgrade the Modal SDK to 0.11.0 and use the standard V2 sandbox creation API by default.

## 1.9.12

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 1.9.11

### Patch Changes

- ea5be06: Harden the relative `filesystem.*` path resolution: `remove(''|'.'|'./')` no longer collapses to the sandbox workdir (it is rejected before resolution instead of recursively deleting it), and a failed `pwd` workdir probe is evicted instead of being cached as `/` forever — the next filesystem operation probes again.

## 1.9.10

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 1.9.9

### Patch Changes

- a5b4353: Accept relative paths in `sandbox.filesystem` operations. Providers whose native file APIs require absolute paths (Modal `filesystem.*`, createos `files.*`, Sail `fs.*`) previously rejected or misrouted relative paths; they are now resolved against the sandbox's exec working directory — probed once via `pwd` and cached — so `filesystem.writeFile('a.txt', ...)` and `runCommand('cat a.txt')` address the same file. Absolute paths skip the probe entirely; `.` segments and duplicate slashes are normalized, while `..` segments are left for the sandbox filesystem to resolve physically.

## 1.9.8

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 1.9.7

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 1.9.6

### Patch Changes

- 1f0acfe: Route filesystem operations through Modal's Sandbox.filesystem API (readText/writeText/makeDirectory/listFiles/stat/remove) so they work on V2 (scalable) sandboxes, where the deprecated Sandbox.open and shell-backed fallbacks are unreliable.

## 1.9.5

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 1.9.4

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 1.9.3

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - @computesdk/provider@2.1.3

## 1.9.2

### Patch Changes

- 5812a55: Await `process.stdout.readText()`, `process.stderr.readText()`, and `process.wait()` in parallel inside `runCommand` and filesystem ops (`readFile` cat-fallback, `mkdir`, `readdir`, `remove`), removing a serial round trip per exec.

## 1.9.1

### Patch Changes

- d1a81bb: Build the cached `Image` once per provider instance instead of deferring to each `sandbox.create()` call. Concurrent `sandbox.create()` callers now share a single `ImageGetOrCreate` RPC for the default image (or a given template/snapshot id), instead of each call independently triggering one.

## 1.9.0

### Minor Changes

- f4941b9: Add `scalableSandboxes` option to the Modal provider, enabling Modal's experimental scalable sandbox creation. Configurable via provider config or per `create()` call.

### Patch Changes

- f1d87cb: Cache resolved `Image` per provider instance in `modal.sandbox.create`, sharing a single Modal API call across concurrent bursts of sandbox creations for the same template/snapshot id (or default image).

## 1.8.46

### Patch Changes

- Add `scalableSandboxes` to opt into Modal's scalable sandboxes create path.

## 1.8.45

### Patch Changes

- 643c935: Use `encryptedPorts` instead of `unencryptedPorts` when creating Modal sandboxes. This ensures the SDK <> sandbox connection is TLS-wrapped (https://) rather than plaintext (http://), improving both security and latency per Modal's recommendation.
  - computesdk@4.1.2
  - @computesdk/provider@2.1.2

## 1.8.44

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1
  - @computesdk/provider@2.1.1

## 1.8.43

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0
  - @computesdk/provider@2.1.0

## 1.8.42

### Patch Changes

- e84e734: Migrate to Modal JS SDK v0.7. Replaces the static API (App.lookup, Sandbox.fromId, app.createSandbox) with the new ModalClient subsystem API (client.apps.fromName, client.sandboxes.create, client.sandboxes.fromId), caches the App as a Promise<App> to keep the modal() factory synchronous, clarifies the auth error message to mention both config and env var credentials, and aligns the README with the v3 SDK.

## 1.8.41

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0
  - @computesdk/provider@2.0.0

## 1.8.40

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

## 1.8.39

### Patch Changes

- Updated dependencies [a321f01]
  - computesdk@2.6.0
  - @computesdk/provider@1.3.0

## 1.8.38

### Patch Changes

- 7c53d28: Add `buildShellCommand` utility to unify shell command building across providers

  Centralizes cwd/env handling into a single `buildShellCommand` function in
  `@computesdk/provider`, fixing bugs where env vars didn't work with cwd set
  (docker, sprites, hopx) and where values weren't properly quoted (namespace,
  sprites, hopx). All shell-based providers now use the shared utility.

- Updated dependencies [7c53d28]
  - @computesdk/provider@1.2.0

## 1.8.37

### Patch Changes

- Updated dependencies [3e6a91a]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.8.37

### Patch Changes

- Updated dependencies [9a312d2]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.8.37

### Patch Changes

- Updated dependencies [b34d97f]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.8.36

### Patch Changes

- Updated dependencies [45f918b]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 1.8.36

### Patch Changes

- Updated dependencies [0b97465]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 1.8.35

### Patch Changes

- Updated dependencies [5f1b08f]
  - computesdk@2.5.2
  - @computesdk/provider@1.0.32

## 1.8.32

### Patch Changes

- Updated dependencies [3c4e595]
  - computesdk@2.4.0
  - @computesdk/provider@1.0.29

## 1.8.31

### Patch Changes

- Updated dependencies [d49d036]
  - computesdk@2.3.0
  - @computesdk/provider@1.0.28

## 1.8.30

### Patch Changes

- f0bf381: Update packages for direct providers, fix runloop keep_alive default, and update daytona list method

## 1.8.29

### Patch Changes

- Updated dependencies [5b010a3]
  - computesdk@2.2.1
  - @computesdk/provider@1.0.27

## 1.8.28

### Patch Changes

- Updated dependencies [55b793e]
  - computesdk@2.2.0
  - @computesdk/provider@1.0.26

## 1.8.27

### Patch Changes

- Updated dependencies [a5a7f63]
  - computesdk@2.1.2
  - @computesdk/provider@1.0.25

## 1.8.26

### Patch Changes

- Updated dependencies [2c9468b]
  - computesdk@2.1.1
  - @computesdk/provider@1.0.24

## 1.8.25

### Patch Changes

- Updated dependencies [9e7e50a]
  - computesdk@2.1.0
  - @computesdk/provider@1.0.23

## 1.8.24

### Patch Changes

- Updated dependencies [e3ed89b]
  - computesdk@2.0.2
  - @computesdk/provider@1.0.22

## 1.8.23

### Patch Changes

- ca82472: Bump versions to skip burned version numbers from rollback.

## 1.8.22

### Patch Changes

- Updated dependencies [53506ed]
  - computesdk@2.0.1
  - @computesdk/provider@1.0.21

## 1.8.21

### Patch Changes

- Updated dependencies [9946e72]
  - computesdk@1.21.1
  - @computesdk/provider@1.0.20

## 1.8.20

### Patch Changes

- Updated dependencies [7ba17e1]
  - computesdk@1.21.0
  - @computesdk/provider@1.0.19

## 1.8.19

### Patch Changes

- Updated dependencies [2b30125]
- Updated dependencies [2b30125]
  - computesdk@1.20.0
  - @computesdk/provider@1.0.18

## 1.8.18

### Patch Changes

- Updated dependencies [68b5296]
  - computesdk@1.19.0
  - @computesdk/provider@1.0.17

## 1.8.17

### Patch Changes

- Updated dependencies [59147ac]
  - computesdk@1.18.2
  - @computesdk/provider@1.0.16

## 1.8.16

### Patch Changes

- Updated dependencies [688ca54]
- Updated dependencies [688ca54]
  - computesdk@1.18.1
  - @computesdk/provider@1.0.15

## 1.8.15

### Patch Changes

- Updated dependencies [128edac]
  - computesdk@1.18.0
  - @computesdk/provider@1.0.14

## 1.8.14

### Patch Changes

- Updated dependencies [79c9fc5]
  - computesdk@1.17.0
  - @computesdk/provider@1.0.13

## 1.8.13

### Patch Changes

- Updated dependencies [208a400]
  - computesdk@1.16.0
  - @computesdk/provider@1.0.12

## 1.8.12

### Patch Changes

- Updated dependencies [25341eb]
  - computesdk@1.15.0
  - @computesdk/provider@1.0.11

## 1.8.11

### Patch Changes

- Updated dependencies [0c58ba9]
  - computesdk@1.14.0
  - @computesdk/provider@1.0.10

## 1.8.10

### Patch Changes

- Updated dependencies [3333388]
  - computesdk@1.13.0
  - @computesdk/provider@1.0.9

## 1.8.9

### Patch Changes

- Updated dependencies [4decff7]
  - @computesdk/provider@1.0.8
  - computesdk@1.12.1

## 1.8.8

### Patch Changes

- Updated dependencies [fdda069]
  - computesdk@1.12.0
  - @computesdk/provider@1.0.7

## 1.8.7

### Patch Changes

- Updated dependencies [7c8d968]
  - computesdk@1.11.1
  - @computesdk/provider@1.0.6

## 1.8.6

### Patch Changes

- Updated dependencies [40d66fc]
  - computesdk@1.11.0
  - @computesdk/provider@1.0.5

## 1.8.5

### Patch Changes

- computesdk@1.10.3
- @computesdk/provider@1.0.4

## 1.8.4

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

## 1.8.3

### Patch Changes

- Updated dependencies [07e0953]
  - computesdk@1.10.2
  - @computesdk/provider@1.0.2

## 1.8.2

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

## 1.8.1

### Patch Changes

- Updated dependencies [38caad9]
- Updated dependencies [f2d4273]
  - computesdk@1.10.0

## 1.8.0

### Minor Changes

- 13bb329: update docker image for gateway deployment

## 1.7.2

### Patch Changes

- Updated dependencies [251f324]
  - computesdk@1.9.6

## 1.7.1

### Patch Changes

- Updated dependencies [b027cd9]
  - computesdk@1.9.5

## 1.7.0

### Minor Changes

- 64569f1: implement ports update for modal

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

## 1.5.0

### Minor Changes

- 70ca324: add ports to modal provider config

## 1.4.8

### Patch Changes

- a146b97: Adding in proper background command via background: true
- Updated dependencies [a146b97]
  - computesdk@1.8.8

## 1.4.7

### Patch Changes

- Updated dependencies [04ffecf]
  - computesdk@1.8.7

## 1.4.6

### Patch Changes

- 51b9259: Adding support for Compute CLI
- Updated dependencies [51b9259]
  - computesdk@1.8.6

## 1.4.5

### Patch Changes

- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
  - computesdk@1.8.5

## 1.4.4

### Patch Changes

- Updated dependencies [11a3b8c]
- Updated dependencies [11a3b8c]
  - computesdk@1.8.4

## 1.4.3

### Patch Changes

- Updated dependencies [483c700]
  - computesdk@1.8.3

## 1.4.2

### Patch Changes

- Updated dependencies [66d50b9]
  - computesdk@1.8.2

## 1.4.1

### Patch Changes

- computesdk@1.8.1

## 1.4.0

### Minor Changes

- 99b807c: Integrating packages w/ @computesdk/client

### Patch Changes

- Updated dependencies [99b807c]
  - computesdk@1.8.0

## 1.3.6

### Patch Changes

- computesdk@1.7.6

## 1.3.5

### Patch Changes

- computesdk@1.7.5

## 1.3.4

### Patch Changes

- computesdk@1.7.4

## 1.3.3

### Patch Changes

- computesdk@1.7.3

## 1.3.2

### Patch Changes

- computesdk@1.7.2

## 1.3.1

### Patch Changes

- computesdk@1.7.1

## 1.3.0

### Minor Changes

- c9cef90: Minor bump for all packages

## 1.2.5

### Patch Changes

- Updated dependencies [763a9a7]
  - computesdk@1.7.0

## 1.2.4

### Patch Changes

- Updated dependencies [19e4fe6]
  - computesdk@1.6.0

## 1.2.3

### Patch Changes

- Updated dependencies [ede314a]
  - computesdk@1.5.0

## 1.2.2

### Patch Changes

- Updated dependencies [3b23385]
  - computesdk@1.4.0

## 1.2.1

### Patch Changes

- Updated dependencies [be556c2]
  - computesdk@1.3.1

## 1.2.0

### Minor Changes

- fdb1271: Releasing sandbox instances via getInstance method

### Patch Changes

- Updated dependencies [fdb1271]
  - computesdk@1.3.0

## 1.1.0

### Minor Changes

- 1fa3690: Adding instance typing
- 485f706: adding in getInstance w/ typing
- 2b537df: improving standard methods on provider
- d272ac1: Initial modal provider for computesdk

### Patch Changes

- Updated dependencies [1fa3690]
- Updated dependencies [485f706]
- Updated dependencies [2b537df]
- Updated dependencies [8d807e6]
  - computesdk@1.2.0
