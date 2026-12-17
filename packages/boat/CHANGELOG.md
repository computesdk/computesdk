# @computesdk/boat

## 1.0.27

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.26

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.25

### Patch Changes

- 6bbe60d: Declare Boat's one-hour default lifetime and support `extendLifetime`, which moves the sandbox's auto-stop to the given time from now without ever moving it earlier.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.24

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.23

### Patch Changes

- 3a90229: Bump provider SDKs to their latest npm releases:

  - @computesdk/boat: `@boatdev/sdk` ^1.16.2 -> ^1.17.0
  - @computesdk/codewire: `@codewire/sdk` ^0.2.1 -> ^0.2.2
  - @computesdk/freestyle: `freestyle` ^0.2.24 -> ^0.2.25
  - @computesdk/groundbox: `@groundbox/sdk` ^0.6.20 -> ^0.6.22
  - @computesdk/runtime: `withruntime` ^1.14.3 -> ^1.17.0
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.1003 -> 1.0.1043

## 1.0.22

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

## 1.0.21

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.20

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

## 1.0.19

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

## 1.0.18

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.17

### Patch Changes

- cc29751: Bump provider SDKs to their latest npm releases:

  - @computesdk/boat: `@boatdev/sdk` ^1.15.0 -> ^1.15.1
  - @computesdk/gravixlayer: `gravixlayer` 0.1.59 -> 0.1.62
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.900 -> 1.0.941
  - @computesdk/tenki: `@luxorai/sandbox` ^1.9.1 -> ^1.10.0
  - computesdk@4.1.31
  - @computesdk/provider@2.1.37

## 1.0.16

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.15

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

## 1.0.14

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.13

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.12

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.11

### Patch Changes

- 4ca00d6: Boat instances support `pause()` and `resume()`: a stop that saves the disk, then a resume of the same sandbox id. Processes and memory are not preserved (`pauseCapabilities: { memory: false }`).
- 34124e2: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1179.0 -> 3.1181.0
  - @computesdk/boat: `@boatdev/sdk` ^1.14.0 -> ^1.14.1
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.668 -> 1.0.721

## 1.0.10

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

## 1.0.9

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

## 1.0.8

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.7

### Patch Changes

- 95826a8: Add standard `sizeClass` resolvers: boat (`type` presets for md–2xl), northflank (`deploymentPlan` for xs–2xl), neevcloud and microsandbox (exact CPU/memory for every tier). hopx, kosa8 and lelantos take a `sizeTemplates` config with one template per size and report `unconfigured` for sizes without one.

## 1.0.6

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.0.5

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.0.4

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.0.3

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.0.2

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.0.1

### Patch Changes

- be9c2bf: Add the Boat sandbox provider with lifecycle operations, streaming commands with remote timeout cleanup, signed binary file transfers, named snapshots and templates, and HTTPS preview URLs. API errors include Boat's status and error body.
- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17
