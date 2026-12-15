# @computesdk/tangle

## 1.1.21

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

## 1.1.20

### Patch Changes

- ab4d5fd: Reuse the native Tangle client for concurrent creates on one provider so it can distribute overlapping requests across runners.
- 1ca6490: Select a durable Tangle workspace on create or through an inline agent profile. Require confirmation before returning the sandbox and protect replayed allocations on failure.
- 970f130: A Tangle sandbox created with a timeout now lives to it: the adapter sends `idleTimeoutSeconds` equal to `maxLifetimeSeconds`, so the platform's idle suspend no longer stops the box, and any process left running in it, before the timeout.
  - computesdk@4.1.37
  - @computesdk/provider@2.1.43

## 1.1.19

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.1.18

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.1.17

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

## 1.1.16

### Patch Changes

- 3a90229: Bump provider SDKs to their latest npm releases:

  - @computesdk/boat: `@boatdev/sdk` ^1.16.2 -> ^1.17.0
  - @computesdk/codewire: `@codewire/sdk` ^0.2.1 -> ^0.2.2
  - @computesdk/freestyle: `freestyle` ^0.2.24 -> ^0.2.25
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.20 -> ^0.6.22
  - @computesdk/runtime: `withruntime` ^1.14.3 -> ^1.17.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.1003 -> 1.0.1043

## 1.1.15

### Patch Changes

- 31d9b00: Allow callers to select Docker or Firecracker through the Tangle `runtimeBackend` option.
- 1a6126c: Update `@tangle-network/sandbox` to 1.0.1003 for interrupted upload cleanup and negotiated native zstd compression.

## 1.1.14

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

- 602bf91: Support capturing, listing, restoring and deleting Tangle workspace snapshots.

## 1.1.13

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.1.12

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

## 1.1.11

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.1.10

### Patch Changes

- 5f53290: Bump provider SDKs to their latest npm releases:

  - @computesdk/miosa: `@miosa/sdk` ^3.12.0 -> ^3.13.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.870 -> 1.0.900

- cc29751: Bump provider SDKs to their latest npm releases:

  - @computesdk/boat: `@boatdev/sdk` ^1.15.0 -> ^1.15.1
  - @computesdk/gravixlayer: `gravixlayer` 0.1.59 -> 0.1.62
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.900 -> 1.0.941
  - @computesdk/tenki: `@luxorai/sandbox` ^1.9.1 -> ^1.10.0
  - computesdk@4.1.31
  - @computesdk/provider@2.1.37

## 1.1.9

### Patch Changes

- 82c36a8: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1184.0 -> 3.1185.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1184.0 -> 3.1185.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1184.0 -> 3.1185.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1184.0 -> 3.1185.0
  - @computesdk/aws: `@aws-sdk/types` 3.975.1 -> 3.975.2
  - @computesdk/miosa: `@miosa/sdk` ^3.11.0 -> ^3.12.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.840 -> 1.0.870
  - @computesdk/tenki: `@luxorai/sandbox` ^1.9.0 -> ^1.9.1

## 1.1.8

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.1.7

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

## 1.1.6

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.1.5

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.1.4

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.1.3

### Patch Changes

- 34124e2: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1179.0 -> 3.1181.0
  - @computesdk/boat: `@boatdev/sdk` ^1.14.0 -> ^1.14.1
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.668 -> 1.0.721

## 1.1.2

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

- deba50c: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1178.0 -> 3.1179.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1178.0 -> 3.1179.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1178.0 -> 3.1179.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1178.0 -> 3.1179.0
  - @computesdk/blaxel: `@blaxel/core` ^0.3.41 -> ^0.3.42
  - @computesdk/boat: `@boatdev/sdk` ^1.13.2 -> ^1.14.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.619 -> 1.0.668

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.1.1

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

## 1.1.0

### Minor Changes

- 3e27844: Support command-only Tangle sandboxes through the `agent` option on the provider or an individual create.

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- 50e354b: Update the Tangle Sandbox SDK to 1.0.501. Concurrent control requests can share HTTP/2 connections on supported Node.js versions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.5

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.0.4

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.0.3

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.0.2

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.0.1

### Patch Changes

- 2e56c84: Add Tangle Sandbox provider
