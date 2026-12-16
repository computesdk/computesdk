# @computesdk/railway

## 2.0.44

### Patch Changes

- 96b37b4: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1189.0 -> 3.1190.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1189.0 -> 3.1190.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1189.0 -> 3.1190.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1189.0 -> 3.1190.0
  - @computesdk/bead: `e2b` ^2.64.0 -> ^2.68.0
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.22 -> ^0.6.33
  - @computesdk/inis: `ws` ^8.18.1 -> ^8.23.2
  - @computesdk/lightning: `@lightningai/sdk` ^2026.12.10 -> ^2026.12.14
  - @computesdk/railway: `railway` ^3.22.1 -> ^3.23.1
  - @computesdk/render: `@renderinc/sdk` ^1.15.0 -> ^1.16.0
  - @computesdk/runtime: `withruntime` ^1.19.1 -> ^1.21.1
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.1064 -> 1.0.1102
  - @computesdk/tenki: `@luxorai/sandbox` ^1.12.1 -> ^1.12.2

## 2.0.43

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 2.0.42

### Patch Changes

- dc98d11: Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 2.0.41

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 2.0.40

### Patch Changes

- 2244a31: Bump provider SDKs to their latest npm releases:

  - @computesdk/freestyle: `freestyle` ^0.2.25 -> ^0.2.26
  - @computesdk/railway: `railway` ^3.22.0 -> ^3.22.1
  - @computesdk/runtime: `withruntime` ^1.17.0 -> ^1.19.1
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.1043 -> 1.0.1064
  - @computesdk/tenki: `@luxorai/sandbox` ^1.12.0 -> ^1.12.1

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 2.0.39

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

## 2.0.38

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 2.0.37

### Patch Changes

- 19e91d7: Stop refusing sizes over a plan or account limit; the SDK now refuses only what a provider can never run.

  - Daytona: `xs` and `3xl` request a disk like the other sizes (5× RAM): `xs` 5 GiB (v2 and v0), `3xl` 320 GiB. v2 and v0 drop their assumed CPU/RAM caps (Daytona sets per-sandbox limits per organization), so v0 now supports `xl`–`3xl`, sent without a disk so Daytona uses its default.
  - Railway: `2xl` and `3xl` are supported; the size maximum is per plan, with Enterprise set per agreement.

## 2.0.36

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 2.0.35

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 2.0.34

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 2.0.33

### Patch Changes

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

## 2.0.32

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 2.0.31

### Patch Changes

- eeeb0f4: Declare documented US sandbox placement and accept native region selection for MIOSA, Railway, Sail and Uno. Discover regional account placement from the configured key, domain or endpoint where supported. Use E2B's configured deployment domain for sandbox, snapshot, template and volume operations.
- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 2.0.30

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 2.0.29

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
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 2.0.28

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

## 2.0.27

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 2.0.26

### Patch Changes

- f39446b: Map `sizeClass` `xs` through `xl` to exact Railway `resources` (vCPU / decimal GB) on fresh and checkpoint creates; `2xl` and `3xl` are `unsupported` (Railway's listed maximum is 24 vCPU / 24 GB).
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 2.0.25

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 2.0.24

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 2.0.23

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 2.0.22

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 2.0.21

### Patch Changes

- fbdf09f: Honor native Railway CPU and decimal-GB memory overrides for sandbox creates and checkpoint restores through the public API. Reject invalid resource values instead of silently using workspace defaults.

## 2.0.20

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 2.0.19

### Patch Changes

- 1904e82: Add snapshot support backed by Railway sandbox checkpoints (create, list, delete, and restore via `sandbox.create({ snapshotId })`), and move the filesystem onto Railway's native `sandbox.files` API.
- 1904e82: Declare snapshot capabilities: a Railway checkpoint keeps the whole root filesystem (including `/tmp`, not `/dev/shm`), boots restores fresh without running processes, and leaves the source running; the conformance suite now runs snapshot tests live. An exec whose WebSocket never opened is retried even when its timeout fired while connecting.
- 1904e82: Stream command output natively through `sandbox.exec`, pass `env`/`cwd` through `sandbox.exec` so env reaches every part of a compound command, make command timeouts kill the process in the sandbox instead of only closing the client session, and retry execs whose session never opened.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 2.0.18

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 2.0.17

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 2.0.16

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 2.0.15

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 2.0.14

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 2.0.13

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 2.0.12

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 2.0.11

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 2.0.10

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 2.0.9

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 2.0.8

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 2.0.7

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 2.0.6

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 2.0.5

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 2.0.4

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 2.0.3

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 2.0.2

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 2.0.1

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 2.0.0

### Major Changes

- 30150ee: Republish @computesdk/railway as a real sandbox provider.

  The 1.x line on npm (up to 1.2.2) was a non-functional placeholder. This release
  ships the actual Railway Sandboxes provider (command execution, shell-based
  filesystem, list/get/destroy). The package baseline is realigned to the current
  npm version and bumped to 2.0.0 so the published implementation takes effect.

## 1.0.1

### Patch Changes

- 447dedf: Add Railway provider
