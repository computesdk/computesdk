# @computesdk/platform

## 0.2.40

### Patch Changes

- d2562b8: Exact sizes on the hosted platform. `sizeMatch: 'exact'` (or `defaults.sizeMatch`) on a `platform()` create or plan places only on providers whose box is exactly the size's vCPU and memory, where a size is otherwise a minimum; `PlatformSizeMatch` is exported. The CLI adds `--size-exact` to `new`, `sandboxes create`, `run`, `route`/`quote`, group creates and `tasks start`, its help lists each size's exact shape, and `route` prints the platform's size note when a minimum pick boots a bigger shape.
- Updated dependencies [d2562b8]
  - computesdk@4.2.11

## 0.2.39

### Patch Changes

- Updated dependencies [11fef54]
- Updated dependencies [37831bf]
  - computesdk@4.2.10

## 0.2.38

### Patch Changes

- Updated dependencies [24ff1e6]
  - computesdk@4.2.9

## 0.2.37

### Patch Changes

- Updated dependencies [2244ef3]
- Updated dependencies [2244ef3]
- Updated dependencies [2244ef3]
  - computesdk@4.2.8

## 0.2.36

### Patch Changes

- Updated dependencies [b78ab4f]
  - computesdk@4.2.7

## 0.2.35

### Patch Changes

- Updated dependencies [93b483c]
  - computesdk@4.2.6

## 0.2.34

### Patch Changes

- Updated dependencies [2986d38]
  - computesdk@4.2.5

## 0.2.33

### Patch Changes

- Updated dependencies [ebfa1a0]
  - computesdk@4.2.4

## 0.2.32

### Patch Changes

- Updated dependencies [67caf06]
  - computesdk@4.2.3

## 0.2.31

### Patch Changes

- Updated dependencies [93c4a41]
  - computesdk@4.2.2

## 0.2.30

### Patch Changes

- 24f2d0e: Add sandbox compose options (`template`, `modules`, `connections`, `repos`, `prompt`, `setupScript`) to the platform SDK and `compute new` / `compute instances create`, and add `templates` (CRUD + `build`) and `connections` commands under both `compute instances` and top-level `compute`.
- Updated dependencies [24f2d0e]
  - computesdk@4.2.1

## 0.2.29

### Patch Changes

- Updated dependencies [1d795be]
  - computesdk@4.2.0

## 0.2.28

### Patch Changes

- Updated dependencies [c742c3c]
  - computesdk@4.1.40

## 0.2.27

### Patch Changes

- Updated dependencies [8f589e5]
- Updated dependencies [70490b6]
- Updated dependencies [ff04748]
  - computesdk@4.1.39

## 0.2.26

### Patch Changes

- Updated dependencies [34e2008]
  - computesdk@4.1.38

## 0.2.25

### Patch Changes

- computesdk@4.1.37

## 0.2.24

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36

## 0.2.23

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35

## 0.2.22

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34

## 0.2.21

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33

## 0.2.20

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32

## 0.2.19

### Patch Changes

- computesdk@4.1.31

## 0.2.18

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30

## 0.2.17

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29

## 0.2.16

### Patch Changes

- 315fe3d: Add sandbox create dry runs. `compute new --dry-run` and `compute instances create --dry-run` send the create with `dryRun: true` and print the plan (placement, rate, estimated cost, hold against balance, the router walk with each entry's verdict, how `auto`/`cheapest` spread creates across managed accounts and at what rate, cooling providers, warm-pool eligibility and replay) without creating anything; `--json` prints the plan and the command exits 1 when it cannot place. The SDK adds `compute.instances.plan(options)` (also `compute.sandbox.plan` and the platform provider's `instances.plan`), taking the same options as create and resolving with a typed `SandboxPlan`; the plan types are exported from `computesdk` and `@computesdk/platform`. Against a server that does not yet support `dryRun`, a plan that comes back as a created sandbox destroys that sandbox and fails with `dry_run_unsupported`.
- c2bf480: Sandbox creates and plans through the platform router take per-request routing overrides: `strategy` (`auto` | `cheapest` | `custom`), `byok` (`off` | `first` | `fallback` | `only`), `only` and `ignore` (provider names). They also work in `platform({ defaults })`, and a call's values merge field by field over the defaults. Router options can't be combined with `providerOrder`: a call's `providerOrder` replaces the default router options, and the call's router options replace a default `providerOrder`. To pin one provider and choose whose account pays, use `only: ['e2b']` with `byok`. Previously, passing any of these options threw `The platform provider supports size, or cpus/memoryMb/diskMb`. The org's saved routing settings still apply to anything a request leaves out, and an org with `lockOverrides` refuses these options.
- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28

## 0.2.15

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27

## 0.2.14

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26

## 0.2.13

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25

## 0.2.12

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24

## 0.2.11

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23

## 0.2.10

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22

## 0.2.9

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21

## 0.2.8

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20

## 0.2.7

### Patch Changes

- 1fc7e73: Bundle the ComputeSDK router in computesdk and use it by default for the compute.instances singleton. Include saved CLI login resolution, retain explicit provider routing, and share the provider/runtime and platform exports with the compatibility packages.
- Updated dependencies [1fc7e73]
  - computesdk@4.1.19

## 0.2.6

### Patch Changes

- @computesdk/provider@2.1.24

## 0.2.5

### Patch Changes

- a995462: Accept the `2xlarge` (16 vCPU / 32 GiB) and `3xlarge` (32 vCPU / 128 GiB) platform sizes on create, matching the platform API and CLI.

## 0.2.4

### Patch Changes

- da83167: Make the CLI router-first. `compute sandboxes settings` / `compute actions settings` show the router: managed routing (ComputeSDK default or your own managed order) and BYOK use, and `settings set` takes `--routing`, `--byok off|first|fallback|only` and `--byok-order` (`--order` stays as a hidden alias). New `compute sandboxes route` shows where a create would land, whether it's billed from ComputeSDK credit (managed) or by your provider (BYOK), the price and the router's walk; `quote` remains as a hidden alias. Sandbox output labels each placement managed or BYOK. Market commands and flags are hidden from help. `compute sandboxes create|route --provider daytona[,e2b]` narrows the router to those providers for one request, keeping its BYOK mode and order. Add `--byok` (only your own keys) or `--managed` (only ComputeSDK managed accounts) to override the router's BYOK mode for that request. `create --order` is hidden (still accepted). New `compute new` is short for `compute sandboxes create`; `compute new vercel` or `compute new --vercel` picks the provider (same as `--provider vercel`). `create` / `new` print where the router will place the sandbox (provider, managed or BYOK, size, who bills it) before waiting for it to boot.

## 0.2.3

### Patch Changes

- 7b74e97: Update the optional `@benchsdk/cli` peer to 0.9.3.
- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23

## 0.2.2

### Patch Changes

- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22

## 0.2.1

### Patch Changes

- Updated dependencies [24803d6]
  - @computesdk/provider@2.1.21

## 0.2.0

### Minor Changes

- 0a54571: New `@computesdk/platform` provider: hosted ComputeSDK Platform sandboxes behind the same `compute`/`sandbox` interface — market placement, own-keys provider orders, quotes and org billing handled server-side. The shared transport (`PlatformClient`, `PlatformApiError`, `PlatformClientError`, `resolvePlatformAuth`, SSE readers) moved out of the CLI into this package; the CLI imports it and keeps the old `actions-client` names re-exported for one release. `compute sandboxes exec` gains `--cwd` and `-e/--env` like `spawn`. In `computesdk`, `createWithFallback` now rethrows immediately on an error flagged `fallback: false`, and the all-failed error keeps the original errors on `.errors`.

### Patch Changes

- Updated dependencies [2bd2e7d]
  - @computesdk/provider@2.1.20
