# @computesdk/aws

## 1.0.38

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

## 1.0.37

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.36

### Patch Changes

- 9ba7047: `runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.35

### Patch Changes

- 6bbe60d: Declare instance lifetimes: an AgentCore session lasts 15 minutes by default and 8 hours at most; an EC2 instance has no lifetime limit. Neither can be extended.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.34

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.33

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

## 1.0.32

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.31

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

## 1.0.30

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

## 1.0.29

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.28

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.27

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

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.23

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.22

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.21

### Patch Changes

- 34124e2: Bump provider SDKs to their latest npm releases:

  - @computesdk/aws: `@aws-sdk/client-bedrock-agentcore` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-ec2` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-s3` 3.1179.0 -> 3.1181.0
  - @computesdk/aws: `@aws-sdk/client-ssm` 3.1179.0 -> 3.1181.0
  - @computesdk/boat: `@boatdev/sdk` ^1.14.0 -> ^1.14.1
  - @computesdk/tangle: `@tangle-network/sandbox` 1.0.668 -> 1.0.721

## 1.0.20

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

## 1.0.19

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

## 1.0.18

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.0.17

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.0.16

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.0.15

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.0.14

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.0.13

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.0.12

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.0.11

### Patch Changes

- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.0.10

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.0.9

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.0.8

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.0.7

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.0.6

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.0.5

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.0.4

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.0.3

### Patch Changes

- 68f3e19: EC2: remove spilled output files when SSM reports a command `Cancelled`, or when partial output after a timeout can't be read back.
- 51ffdd3: aws-ec2: default `HOME` for SSM commands (the agent leaves it unset, which breaks tools like act), and add an optional `getUrl` config hook so an ingress layer can provide preview URLs.

## 1.0.2

### Patch Changes

- df6960f: Add the AWS Bedrock AgentCore Code Interpreter provider at `@computesdk/aws/agentcore` (`import { agentcore } from '@computesdk/aws/agentcore'`), moved from `@computesdk/agentcore`. The provider name stays `agentcore`.
- a646a73: EC2: return full command output without S3. Output past SSM's 24,000-character inline limit is spilled to files on the instance and read back in chunks, capped per stream by the new `maxOutputBytes` (default 4 MiB). `outputS3Bucket` remains the fast path.
- 2b6f707: EC2: fix large stderr being cut to SSM's 8,000-character stderr limit (spill threshold and S3 fallback now use it, and read-back chunks always come back on stdout); remove spilled output files when a command is cancelled at the client deadline.

## 1.0.1

### Patch Changes

- 3dff496: Add `@computesdk/aws` with the EC2 provider at `@computesdk/aws/ec2` (on-demand or Spot instances from a launch template, commands over SSM Run Command)
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12
