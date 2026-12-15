# @computesdk/freestyle

## 0.2.42

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.2.41

### Patch Changes

- dc98d11: Keep provider rate limits recognisable: re-wrapped create errors (and some getUrl errors) now carry the original SDK error as `cause`, so its HTTP status, code and retry-after hint survive. E2B and Modal no longer report a rate limit (E2B `RateLimitError`/429, Modal gRPC `RESOURCE_EXHAUSTED`) as "quota exceeded"; Vercel names the HTTP status of an API error whose message is empty (a 429 reads "rate limited"); Superserve tells a rate limit apart from a quota; Cloud Run gateway errors carry `status` and `retryAfter`.
- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.2.40

### Patch Changes

- 6bbe60d: Support `extendLifetime` on Freestyle VMs that have a `ttlSeconds` deadline, setting it (counted from creation) to the VM's age plus the time asked for. VMs without a deadline are left as they are.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.2.39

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

## 0.2.38

### Patch Changes

- 3a90229: Bump provider SDKs to their latest npm releases:

  - @computesdk/boat: `@boatdev/sdk` ^1.16.2 -> ^1.17.0
  - @computesdk/codewire: `@codewire/sdk` ^0.2.1 -> ^0.2.2
  - @computesdk/freestyle: `freestyle` ^0.2.24 -> ^0.2.25
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.20 -> ^0.6.22
  - @computesdk/runtime: `withruntime` ^1.14.3 -> ^1.17.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.1003 -> 1.0.1043

## 0.2.37

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.2.36

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.2.35

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.2.34

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.2.33

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.2.32

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.2.31

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.2.30

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.2.29

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.2.28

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

## 0.2.27

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.2.26

### Patch Changes

- eaec2cd: Add the `3xl` standard size (32 vCPU / 64 GiB). Size mappings can now record the provider's listed shape in `resolved` (including `diskMiB`). vCPU picks the size: a shape needs at least the size's vCPU and fewer than the next size's. Memory is a floor with a 10% tolerance (`INSTANCE_SIZE_MEMORY_TOLERANCE`): extra RAM is allowed, and RAM below the size needs `belowStandard` with the provider limit and is recorded as `memoryShortfallMiB`. Archil `3xl` is now supported (32 vCPU / 64 GiB); Namespace maps `xs` to its 1x2 minimum shape and `3xl` to 32x64.
- ba525c6: Freestyle standard sizes: `md` boots `freestyle/ubuntu-sm`, `2xl` and `3xl` grow the runtime snapshot like `xl`, and `xs`/`sm` are `unsupported`. Resolutions now report the snapshot's disk.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.2.25

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.2.24

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.2.23

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.2.22

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.2.21

### Patch Changes

- fc09449: Reject CPU or memory requests below the boot snapshot's resources instead of silently returning a larger VM, and honor environment-selected snapshots when checking standard size availability.

## 0.2.20

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.2.19

### Patch Changes

- 1904e82: Snapshot-resolution unit tests no longer pick up `FREESTYLE_SNAPSHOT_ID`/`FREESTYLE_API_URL` from the environment, and the live conformance suite now covers streaming output and interactive processes.
- 1904e82: Expose Freestyle's native pause/resume as `instance.pause()`/`resume()` (memory kept) and declare snapshot capabilities (whole rootfs plus memory, source keeps running).
- 1904e82: Default sandboxes can now be paused and resumed (kept 5 minutes after stop instead of deleted on stop; `ephemeral: true` keeps the old behaviour), honour `sizeClass` `lg`/`xl` and `cpu`/`memory` by growing the VM with `resize`, and run commands longer than five minutes on a re-baked runtime snapshot with the current guest agent.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.2.18

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.2.17

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.2.16

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.2.15

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.2.14

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.2.13

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.2.12

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.2.11

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.2.10

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.2.9

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.2.8

### Patch Changes

- 75273a4: Clamp `runCommand` timeouts to Freestyle's 5-minute exec cap. The exec API rejects `timeoutMs` above 300000; a caller carrying a longer deadline (e.g. a job timeout forwarded verbatim) got an API error instead of a run. Timeouts are now clamped to the documented maximum.

## 0.2.7

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.2.6

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.2.5

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.2.4

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.2.3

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

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.2.2

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.2.1

### Patch Changes

- 8c037f3: Resolve the runtime snapshot on the create instead of looking it up first.

  Every cold `create` began by paging `vms.snapshots.list` to find the
  `computesdk-freestyle-runtime` snapshot by slug, and only then booted a VM. The
  Freestyle API already resolves `snapshotId` from an id, your own slug, or a
  public `{owner}/{slug}`, so that lookup was a round trip for something the
  create could do itself — and it landed in the worst place, since concurrent
  sandboxes all waited on the one shared lookup before any of them could start.

  `create` now names the snapshot by slug and boots straight away. The bake still
  happens, once, if the API answers `NOT_FOUND` — the existing in-flight promise
  keeps a burst of misses from baking a snapshot each, and the slug persists the
  result across processes.

  Measured against the live API from a client one continent away, the lookup was
  worth ~100ms on every sandbox in a burst.

- 01733f6: Update the Freestyle SDK dependency to ^0.2.11.

## 0.2.0

### Minor Changes

- 21fb6ed: Rebuild the Freestyle provider on the current `freestyle` SDK (the `freestyle-sandboxes` package it used is no longer maintained). The first sandbox on an account bakes a Node + Python runtime snapshot once and caches it (override with `snapshotId` / `FREESTYLE_SNAPSHOT_ID`); every sandbox after boots in ~200–300 ms. Commands run as root, so `HOME`, `apt`, `npm`, and `pip` work. Adds `snapshotId`, `baseUrl`, `idleTimeoutSeconds`, `persistent`, and `firewall` config options. `getUrl` is unsupported — Freestyle exposes VMs through mapped domains, not a stock per-port URL.

## 0.1.12

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.1.11

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.1.10

### Patch Changes

- Updated dependencies [607a11b]
  - computesdk@4.1.3
  - @computesdk/provider@2.1.3

## 0.1.9

### Patch Changes

- computesdk@4.1.2
- @computesdk/provider@2.1.2

## 0.1.8

### Patch Changes

- Updated dependencies [eca5ec2]
  - computesdk@4.1.1
  - @computesdk/provider@2.1.1

## 0.1.7

### Patch Changes

- Updated dependencies [cc79d78]
  - computesdk@4.1.0
  - @computesdk/provider@2.1.0

## 0.1.6

### Patch Changes

- Updated dependencies [aa4ca58]
  - computesdk@4.0.0
  - @computesdk/provider@2.0.0

## 0.1.5

### Patch Changes

- Updated dependencies [3ef4817]
- Updated dependencies [371f667]
  - @computesdk/provider@1.4.0
  - computesdk@3.0.0

## 0.1.4

### Patch Changes

- Updated dependencies [a321f01]
  - computesdk@2.6.0
  - @computesdk/provider@1.3.0

## 0.1.3

### Patch Changes

- Updated dependencies [7c53d28]
  - @computesdk/provider@1.2.0

## 0.1.2

### Patch Changes

- Updated dependencies [3e6a91a]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 0.1.2

### Patch Changes

- Updated dependencies [9a312d2]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 0.1.2

### Patch Changes

- Updated dependencies [b34d97f]
  - @computesdk/provider@1.1.0
  - computesdk@2.5.4

## 0.1.1

### Patch Changes

- Updated dependencies [45f918b]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 0.1.1

### Patch Changes

- Updated dependencies [0b97465]
  - computesdk@2.5.3
  - @computesdk/provider@1.0.33

## 0.1.0

### Minor Changes

- 5f1b08f: feat: add Freestyle as a new compute provider with Node.js and Python runtime support

### Patch Changes

- Updated dependencies [5f1b08f]
  - computesdk@2.5.2
  - @computesdk/provider@1.0.32
