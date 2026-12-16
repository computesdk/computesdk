# @computesdk/codewire

## 0.1.8

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.1.7

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.1.6

### Patch Changes

- 6bbe60d: Declare the Codewire lifetime (one hour by default) and support `extendLifetime`, which adds only the TTL needed to keep the sandbox alive for the given time from now.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.1.5

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.1.4

### Patch Changes

- 3a90229: Bump provider SDKs to their latest npm releases:

  - @computesdk/boat: `@boatdev/sdk` ^1.16.2 -> ^1.17.0
  - @computesdk/codewire: `@codewire/sdk` ^0.2.1 -> ^0.2.2
  - @computesdk/freestyle: `freestyle` ^0.2.24 -> ^0.2.25
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.20 -> ^0.6.22
  - @computesdk/runtime: `withruntime` ^1.14.3 -> ^1.17.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.1003 -> 1.0.1043

## 0.1.3

### Patch Changes

- cd296c7: Cache organization discovery and Codewire client instances across repeated `codewire()` calls with matching credentials, and add bounded retry on `409 SNAPSHOT_IN_USE` in `snapshot.delete()`.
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

## 0.1.2

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.1.1

### Patch Changes

- 90a3803: Add `@computesdk/codewire` sandbox provider for Codewire Cloud Hypervisor VM (`standard`) and `gvisor` sandboxes, supporting command execution, binary filesystem APIs, memory-preserving pause/resume, live VM snapshots/forks, and preview URLs.
