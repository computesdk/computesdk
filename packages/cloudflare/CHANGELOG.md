# @computesdk/cloudflare

## 2.1.35

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 2.1.34

### Patch Changes

- dc98d11: Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 2.1.33

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 2.1.32

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 2.1.31

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 2.1.30

### Patch Changes

- 891bd8e: Cloudflare supports `xl`, `2xl` and `3xl` (20 GB disk) through the bridge Worker. The bridge's `start()` now waits until the container answers a command, so a start over the account's per-instance limit fails the create with Cloudflare's error instead of returning a sandbox whose container never started. Redeploy the bridge Worker to use the larger sizes; an older bridge or a direct `sandboxBinding` refuses them before creating anything.

## 2.1.29

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 2.1.28

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 2.1.27

### Patch Changes

- 04d3aec: Clamp an execution `timeout` above 15 minutes to 15 minutes instead of failing. Cloudflare stops commands at that ceiling anyway. A `timeout` of 0 or less still throws.
- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 2.1.26

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 2.1.25

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 2.1.24

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 2.1.23

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 2.1.22

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 2.1.21

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 2.1.20

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 2.1.19

### Patch Changes

- 9f8807b: Map standard sizes `xs` through `lg` to exact Cloudflare custom instance types (`vcpu`/`memoryMib`/`diskMb`); `xl` and larger are `unsupported` past the 4 vCPU / 12 GiB per-instance limit.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 2.1.18

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 2.1.17

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 2.1.16

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 2.1.15

### Patch Changes

- b4e7bb0: Restore Node.js in the bridge Worker's `default` container image (base `node:24-trixie-slim` instead of `debian:trixie-slim`) so sandboxes created without an explicit `image` get a Node runtime again.

## 2.1.14

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 2.1.13

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 2.1.12

### Patch Changes

- 1904e82: Add a ComputeSDK bridge Worker for Cloudflare Containers with native file transfer, preview URLs and snapshots. The adapter detects the bridge via `GET /v1/info` and keeps working unchanged against the Cloudflare sandbox demo Worker.
- 1904e82: Move file contents in larger, parallel chunks: writes pack several base64 arguments into each exec and write them at their offsets, and reads are split into 4 MiB ranges so large files no longer exceed exec output limits. Fix the getById unit test for the egress reattach read and add a credential-gated live test.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 2.1.11

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 2.1.10

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 2.1.9

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 2.1.8

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 2.1.7

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 2.1.6

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 2.1.5

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 2.1.4

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 2.1.3

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 2.1.2

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 2.1.1

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 2.1.0

### Minor Changes

- 80d1540: Pass `vcpu`, `memoryMib`, `diskMb`, and `image` from `sandbox.create()` to the sandbox demo Worker to choose the size and image of a new sandbox.

## 2.0.2

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 2.0.1

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 2.0.0

### Major Changes

- 31688c6: Use the Cloudflare sandbox demo Worker for remote and direct Cloudflare sandboxes. Direct mode now calls the Worker's Durable Object RPC API, sandbox IDs use native Durable Object IDs, and filesystem operations run through exec.

## 1.6.18

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 1.6.17

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 1.6.16

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 1.6.15

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 1.6.14

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 1.6.13

### Patch Changes

- 3e2c625: Update the Cloudflare provider remote mode to use the official Cloudflare Sandbox bridge API. New remote deployments no longer require a ComputeSDK-specific gateway Worker; deploy Cloudflare's reference bridge Worker and configure `sandboxUrl` with `sandboxApiKey`. The previous `sandboxSecret` option remains as a deprecated alias for `sandboxApiKey`.

  Direct mode can now opt in to the official bridge WarmPool by passing `warmPool: { binding, target, refreshInterval }` alongside `sandboxBinding`.

- 3e2c625: Fix shell injection risk in the Cloudflare provider's `readdir` direct mode by quoting filesystem paths with `shellQuote` (single-quote based) instead of the insufficient double-quote `shellEscape`. Paths containing `# @computesdk/cloudflare, backticks, or backslashes are now treated as inert literals.

## 1.6.12

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - @computesdk/provider@2.1.3

## 1.6.11

### Patch Changes

- computesdk@4.1.2
- @computesdk/provider@2.1.2

## 1.6.10

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1
  - @computesdk/provider@2.1.1

## 1.6.9

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0
  - @computesdk/provider@2.1.0

## 1.6.8

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0
  - @computesdk/provider@2.0.0

## 1.6.7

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

## 1.6.6

### Patch Changes

- Updated dependencies [a321f01]
  - computesdk@2.6.0
  - @computesdk/provider@1.3.0

## 1.6.5

### Patch Changes

- Updated dependencies [7c53d28]
  - @computesdk/provider@1.2.0

## 1.6.4

### Patch Changes

- Updated dependencies [3e6a91a]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.6.4

### Patch Changes

- Updated dependencies [9a312d2]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.6.4

### Patch Changes

- Updated dependencies [b34d97f]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 1.6.3

### Patch Changes

- Updated dependencies [45f918b]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 1.6.3

### Patch Changes

- Updated dependencies [0b97465]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 1.6.2

### Patch Changes

- 5f3b790: Add SANDBOX_POLL_INTERVAL_MS var to wrangler config per Cloudflare request

## 1.6.1

### Patch Changes

- Updated dependencies [5f1b08f]
  - computesdk@2.5.2
  - @computesdk/provider@1.0.32

## 1.3.36

### Patch Changes

- Updated dependencies [3c4e595]
  - computesdk@2.4.0
  - @computesdk/provider@1.0.29

## 1.3.35

### Patch Changes

- Updated dependencies [d49d036]
  - computesdk@2.3.0
  - @computesdk/provider@1.0.28

## 1.3.34

### Patch Changes

- Updated dependencies [5b010a3]
  - computesdk@2.2.1
  - @computesdk/provider@1.0.27

## 1.3.33

### Patch Changes

- Updated dependencies [55b793e]
  - computesdk@2.2.0
  - @computesdk/provider@1.0.26

## 1.3.32

### Patch Changes

- Updated dependencies [a5a7f63]
  - computesdk@2.1.2
  - @computesdk/provider@1.0.25

## 1.3.31

### Patch Changes

- Updated dependencies [2c9468b]
  - computesdk@2.1.1
  - @computesdk/provider@1.0.24

## 1.3.30

### Patch Changes

- Updated dependencies [9e7e50a]
  - computesdk@2.1.0
  - @computesdk/provider@1.0.23

## 1.3.29

### Patch Changes

- Updated dependencies [e3ed89b]
  - computesdk@2.0.2
  - @computesdk/provider@1.0.22

## 1.3.28

### Patch Changes

- ca82472: Bump versions to skip burned version numbers from rollback.

## 1.3.27

### Patch Changes

- Updated dependencies [53506ed]
  - computesdk@2.0.1
  - @computesdk/provider@1.0.21

## 1.3.26

### Patch Changes

- Updated dependencies [9946e72]
  - computesdk@1.21.1
  - @computesdk/provider@1.0.20

## 1.3.25

### Patch Changes

- Updated dependencies [7ba17e1]
  - computesdk@1.21.0
  - @computesdk/provider@1.0.19

## 1.3.24

### Patch Changes

- Updated dependencies [2b30125]
- Updated dependencies [2b30125]
  - computesdk@1.20.0
  - @computesdk/provider@1.0.18

## 1.3.23

### Patch Changes

- Updated dependencies [68b5296]
  - computesdk@1.19.0
  - @computesdk/provider@1.0.17

## 1.3.22

### Patch Changes

- Updated dependencies [59147ac]
  - computesdk@1.18.2
  - @computesdk/provider@1.0.16

## 1.3.21

### Patch Changes

- Updated dependencies [688ca54]
- Updated dependencies [688ca54]
  - computesdk@1.18.1
  - @computesdk/provider@1.0.15

## 1.3.20

### Patch Changes

- Updated dependencies [128edac]
  - computesdk@1.18.0
  - @computesdk/provider@1.0.14

## 1.3.19

### Patch Changes

- Updated dependencies [79c9fc5]
  - computesdk@1.17.0
  - @computesdk/provider@1.0.13

## 1.3.18

### Patch Changes

- Updated dependencies [208a400]
  - computesdk@1.16.0
  - @computesdk/provider@1.0.12

## 1.3.17

### Patch Changes

- Updated dependencies [25341eb]
  - computesdk@1.15.0
  - @computesdk/provider@1.0.11

## 1.3.16

### Patch Changes

- Updated dependencies [0c58ba9]
  - computesdk@1.14.0
  - @computesdk/provider@1.0.10

## 1.3.15

### Patch Changes

- Updated dependencies [3333388]
  - computesdk@1.13.0
  - @computesdk/provider@1.0.9

## 1.3.14

### Patch Changes

- Updated dependencies [4decff7]
  - @computesdk/provider@1.0.8
  - computesdk@1.12.1

## 1.3.13

### Patch Changes

- Updated dependencies [fdda069]
  - computesdk@1.12.0
  - @computesdk/provider@1.0.7

## 1.3.12

### Patch Changes

- Updated dependencies [7c8d968]
  - computesdk@1.11.1
  - @computesdk/provider@1.0.6

## 1.3.11

### Patch Changes

- Updated dependencies [40d66fc]
  - computesdk@1.11.0
  - @computesdk/provider@1.0.5

## 1.3.10

### Patch Changes

- computesdk@1.10.3
- @computesdk/provider@1.0.4

## 1.3.9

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

## 1.3.8

### Patch Changes

- Updated dependencies [07e0953]
  - computesdk@1.10.2
  - @computesdk/provider@1.0.2

## 1.3.7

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

## 1.3.6

### Patch Changes

- Updated dependencies [38caad9]
- Updated dependencies [f2d4273]
  - computesdk@1.10.0

## 1.3.5

### Patch Changes

- Updated dependencies [251f324]
  - computesdk@1.9.6

## 1.3.4

### Patch Changes

- Updated dependencies [b027cd9]
  - computesdk@1.9.5

## 1.3.3

### Patch Changes

- computesdk@1.9.4

## 1.3.2

### Patch Changes

- Updated dependencies [f38470d]
- Updated dependencies [f38470d]
  - computesdk@1.9.3

## 1.3.1

### Patch Changes

- Updated dependencies [1ac5ad2]
  - computesdk@1.9.1

## 1.3.0

### Minor Changes

- 8002931: Adding in support for ClientSandbox to all packages

### Patch Changes

- Updated dependencies [8002931]
  - computesdk@1.9.0

## 1.2.8

### Patch Changes

- Updated dependencies [a146b97]
  - computesdk@1.8.8

## 1.2.7

### Patch Changes

- Updated dependencies [04ffecf]
  - computesdk@1.8.7

## 1.2.6

### Patch Changes

- 51b9259: Adding support for Compute CLI
- Updated dependencies [51b9259]
  - computesdk@1.8.6

## 1.2.5

### Patch Changes

- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
- Updated dependencies [f0eef79]
  - computesdk@1.8.5

## 1.2.4

### Patch Changes

- Updated dependencies [11a3b8c]
- Updated dependencies [11a3b8c]
  - computesdk@1.8.4

## 1.2.3

### Patch Changes

- Updated dependencies [483c700]
  - computesdk@1.8.3

## 1.2.2

### Patch Changes

- Updated dependencies [66d50b9]
  - computesdk@1.8.2

## 1.2.1

### Patch Changes

- computesdk@1.8.1

## 1.2.0

### Minor Changes

- 99b807c: Integrating packages w/ @computesdk/client

### Patch Changes

- Updated dependencies [99b807c]
  - computesdk@1.8.0

## 1.1.6

### Patch Changes

- computesdk@1.7.6

## 1.1.5

### Patch Changes

- computesdk@1.7.5

## 1.1.4

### Patch Changes

- computesdk@1.7.4

## 1.1.3

### Patch Changes

- computesdk@1.7.3

## 1.1.2

### Patch Changes

- computesdk@1.7.2

## 1.1.1

### Patch Changes

- computesdk@1.7.1

## 1.1.0

### Minor Changes

- c9cef90: Minor bump for all packages

## [1.0.0] - 2024-01-XX

### Added

- Initial release of Cloudflare provider for ComputeSDK
- Full Cloudflare Sandbox SDK integration using `@cloudflare/sandbox`
- Complete implementation of all ComputeSDK provider methods:
  - `create()` - Create new sandboxes using Durable Objects
  - `getById()` - Reconnect to existing sandboxes
  - `list()` - Throws appropriate "not supported" error
  - `destroy()` - Clean up sandbox resources
  - `runCode()` - Execute Python/JavaScript with runtime auto-detection
  - `runCommand()` - Execute shell commands
  - `getInfo()` - Get sandbox status and metadata
  - `getUrl()` - Expose ports and get public URLs
- Full filesystem support:
  - `readFile()` - Read file contents
  - `writeFile()` - Write file contents
  - `mkdir()` - Create directories
  - `readdir()` - List directory contents
  - `exists()` - Check file/directory existence
  - `remove()` - Delete files and directories
- Runtime auto-detection (Python vs Node.js)
- Environment variables support via `setEnvVars()`
- Port forwarding and public URL generation
- Comprehensive error handling with Cloudflare-specific messages
- Full TypeScript support with proper type definitions
- Complete test suite with mocked Cloudflare SDK
- Detailed documentation and usage examples

### Features

- **Edge-Native Execution**: Runs on Cloudflare's global network
- **Durable Objects Integration**: Persistent sandbox state
- **Code Interpreter**: Python and JavaScript execution
- **File System Access**: Complete file operations support
- **Port Forwarding**: Expose services via public URLs
- **Process Management**: Start, monitor, and kill processes
- **Git Integration**: Clone repositories into sandboxes
- **Security**: Isolated container execution
- **Real-time Streaming**: Support for streaming command output

### Documentation

- Complete README with setup instructions
- Configuration examples for wrangler.toml and Dockerfile
- Usage examples for all major features
- Error handling patterns
- Integration examples with Cloudflare Workers
