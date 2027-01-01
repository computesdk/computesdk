# @computesdk/promigence

## 1.0.35

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.34

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.33

### Patch Changes

- d407a21: `getUrl()` now returns a Promigence preview URL for the port, minted with `ports.expose` (an unexpired URL already minted for the port is reused) instead of throwing. `protocol` replaces the URL's scheme. An account with previews switched off gets an `UnsupportedError` that says so.

## 1.0.32

### Patch Changes

- 6bbe60d: Add `extendLifetime(ms)`: it sets a sandbox's total running time to what it has run plus `ms`, clamped to the account's session limit.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.31

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.30

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.29

### Patch Changes

- c0cfb8f: Report each provider's published disk in `sizing.resolved.diskMiB`: CodeSandbox 20 GB per VM, Promigence's per-tier disk, Boat's per-type disk, Agent37's default disk per shape, Daytona's 3 GiB default where no disk is requested, Luxor's 5 GiB default root disk, and Uno's configured default disk for xs, 2xl and 3xl.

## 1.0.28

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.27

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.26

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.25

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

## 1.0.24

### Patch Changes

- 3d2d4f0: Map standard sizes to all of Promigence's published tiers: xs→`xsmall`, md→`small`, lg→`medium`, xl→`large-16` (8 vCPU / 16 GiB, was `large` at 32 GiB), 2xl→`xlarge`, 3xl→`2xlarge`. `sm` is now `unsupported` (no 1 vCPU / 2 GiB tier) instead of `unknown`.

  Without an `image`, every size but md now boots a per-account snapshot built at its tier (`csdk-node22-4cpu-16gb` for lg, and so on) instead of returning `requires-build`; `sizeSnapshots` overrides the names, and `scripts/provider-setup.mjs promigence` builds them.

## 1.0.23

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.22

### Patch Changes

- e70d79b: Update `@promigence/sdk` from 0.1.0-beta.15 to 0.1.0-beta.26. That SDK needs Node.js 22, so the adapter now does too.
- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.21

### Patch Changes

- 948e0ea: `getById` returns null for a sandbox the provider has already torn down but still answers lookups for: a Namespace instance with `destroyedAt` set (a box that failed during boot stays `ERROR`), a Run Cloud sandbox in `destroyed`/`interrupted`/`failed`, and a Promigence sandbox in `ended`.

## 1.0.20

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.19

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.0.18

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.0.17

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.16

### Patch Changes

- d32b7b4: Add standard `sizeClass` mappings: md, lg and xl build the image at the small, medium and large tiers; other sizes and snapshot creates are refused.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.0.15

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.0.14

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.0.13

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.0.12

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.0.11

### Patch Changes

- fbdf09f: Reject tier requests without an image rather than silently creating a sandbox at its snapshot's original size.

## 1.0.10

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.0.9

### Patch Changes

- 1904e82: Files are read, written, checked and listed with shell commands when the Promigence API refuses the installed SDK's files API (path in the URL), so filesystem calls keep working.
- 1904e82: Native `instance.pause()` / `instance.resume()` (files, memory and running processes kept), declared as `provider.sandbox.pause = { memory: true }`; `provider.snapshot.capabilities` declares whole-sandbox snapshots with memory that leave the source running.
- 1904e82: `snapshot.create(sandboxId)` takes a live snapshot of a running sandbox (`sandboxes.snapshot`); restore or fan out with `create({ snapshotId })`.
- 1904e82: Bump `@promigence/sdk` to 0.1.0-beta.15, whose files API sends paths in the request body.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.0.8

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.0.7

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.0.6

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.0.5

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.0.4

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.0.3

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.0.2

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.0.1

### Patch Changes

- 4d37da4: Add Promigence provider
