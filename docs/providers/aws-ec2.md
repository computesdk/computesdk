---
description: >-
  AWS EC2 provider for ComputeSDK - on-demand or Spot EC2 instances from a launch
  template, with commands executed over SSM Run Command.
layout:
  width: default
  title:
    visible: true
  description:
    visible: false
  tableOfContents:
    visible: true
  outline:
    visible: true
  pagination:
    visible: true
  metadata:
    visible: true
  tags:
    visible: true
  actions:
    visible: true
---

# AWS EC2

AWS EC2 provider for ComputeSDK. Each sandbox is one EC2 instance launched from your launch template, on-demand
by default or Spot when you opt in. Commands run over
[SSM Run Command](https://docs.aws.amazon.com/systems-manager/latest/userguide/run-command.html) (`AWS-RunShellScript`).
There is no agent or gateway on the box and no inbound ports: the preinstalled SSM agent dials out.

## Start with the router

[Install the CLI](../getting-started/installation.md#cli), then create a sandbox pinned to AWS EC2:

```bash
compute new aws-ec2
```

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own AWS EC2 key.

To call AWS EC2 directly from your own code with your own credentials, use the adapter package below.

## Installation

```bash
npm install @computesdk/aws
```

## Usage

```typescript
import { ec2 } from '@computesdk/aws/ec2';

// On-demand, everything else comes from the launch template
const compute = ec2({ launchTemplate: 'my-template' }); // region from AWS_REGION

const sandbox = await compute.sandbox.create();
const result = await sandbox.runCommand('node -v', { env: { CI: '1' }, cwd: '/tmp', timeout: 60_000 });
console.log(result.exitCode, result.stdout);
await sandbox.destroy();
```

### Spot

```typescript
import { ec2, isEc2CapacityError } from '@computesdk/aws/ec2';

const compute = ec2({
  region: 'us-east-2',
  launchTemplate: 'computesdk-sandbox-medium',
  instanceType: [
    'c5d.large', 'm7a.large', 'c6in.large', 'r5a.large', 'm5a.large', 'r5ad.large', 'r5b.large',
    'r5n.large', 'c5a.large', 'r6a.large', 'm5ad.large', 'r6in.large', 'm6in.large',
  ],
  spot: { maxPricePerHour: '0.05' },
});

try {
  const sandbox = await compute.sandbox.create({ name: 'bench-1', metadata: { listing: 'lst_42' } });
} catch (error) {
  if (isEc2CapacityError(error)) console.log('No Spot capacity right now:', error.codes);
  else throw error;
}
```

## Configuration

| Option | Required | Description |
|---|---|---|
| `launchTemplate` | yes | Launch template name or id (`lt-...`) |
| `region` | no | AWS region; falls back to `AWS_REGION` |
| `instanceType` | no | One type, or a list to fall back across. Default: the launch template's |
| `subnetIds` | no | Subnets to fall back across, one per AZ. Default: the launch template's |
| `spot` | no | `true` or `{ maxPricePerHour }` for Spot. Default: on-demand |
| `credentials` | no | `AwsCredentialIdentity` or `AwsCredentialIdentityProvider`. Default: AWS SDK credential chain |
| `launchTemplateVersion` | no | Default `$Default` |

Advanced: `readyTimeoutMs` (default `120000`), `pollIntervalMs` (default `2000`),
`maxOutputBytes` (default 4 MiB), `outputS3Bucket` / `outputS3KeyPrefix` (see large output below).

The launch template owns the AMI, IMDS settings, root volume, security group, networking, and an instance profile
that allows SSM. The provider never sets those.

A plain on-demand launch (at most one `instanceType`, no `subnetIds`) is a single `RunInstances` call. Spot,
several instance types, or `subnetIds` use an instant EC2 Fleet over every type × subnet pair
(`price-capacity-optimized` for Spot).

If your launch template doesn't pin a subnet, pass `subnetIds`; otherwise AWS falls back to the default VPC.

### Credentials

There are no API keys in config. Pass a credential provider for short-lived credentials, e.g. on Vercel with OIDC:

```typescript
import { awsCredentialsProvider } from '@vercel/functions/oidc';

ec2({ launchTemplate: 'my-template', credentials: awsCredentialsProvider({ roleArn: process.env.AWS_ROLE_ARN! }) });
```

## Behavior

- **Sandbox ID** is the EC2 instance ID.
- **Tags**: instances and volumes are tagged `computesdk:managed=true` (IAM policies can be conditioned on it),
  `computesdk:sandbox-name` when `name` is set, and every string `metadata` value (sanitized to EC2 tag limits, max 50 tags).
- **Capacity**: when no instance launches because of capacity, price, or quota errors, `create` throws
  `Ec2CapacityError` (`code: 'AWS_EC2_CAPACITY_UNAVAILABLE'`, `codes`, `errors`). Other fleet failures throw `Ec2FleetError`.
- **Readiness**: `create` returns once the instance is `Online` in SSM. On timeout (`Ec2ReadyTimeoutError`) or any
  error the instance is terminated before throwing. `create({ timeout })` overrides `readyTimeoutMs`.
- **Commands run as root** via `AWS-RunShellScript`. `env` is exported and `cwd` is entered in the same script;
  `timeout` maps to SSM `executionTimeout` (seconds, rounded up). Timed-out commands return exit code `124`.
- **Large output**: SSM returns at most 24,000 characters of stdout and 8,000 of stderr inline. Larger output is written to
  `/tmp/computesdk-ssm/` on the instance and read back in ~17 KB chunks (a few SSM calls in parallel, then deleted),
  so it arrives complete but slower: roughly 15–30 s per MB. Each stream keeps its last `maxOutputBytes` (default
  4 MiB) and stderr notes any cut. For big output, set `outputS3Bucket` (the instance profile needs `s3:PutObject`
  and the caller `s3:GetObject`): SSM writes full output there and it is fetched in one request.
- `getById` returns `null` for unknown, terminated/shutting-down, or untagged instances. `list` returns managed
  `pending`/`running` instances. `destroy` is idempotent and refuses to terminate untagged instances.
- `getInstance()` / `getInfo().metadata` expose instance type, AZ, subnet, lifecycle (`spot`/`on-demand`), and launch time.
- **Lifetime**: no limit. An instance runs until `destroy()` terminates it (AWS can still reclaim a Spot instance).
- Not supported: `getUrl` (no inbound traffic) and a native filesystem API (files go through commands).

## Windows

`os: 'windows'` (or the native `platform: 'windows'`) launches a Windows Server instance. By default it is AWS's latest Windows Server 2022 Base AMI (`resolve:ssm:/aws/service/ami-windows-latest/Windows_Server-2022-English-Full-Base`, which has the SSM agent) over the config's launch template. Set `windows` to use your own:

```typescript
ec2({
  launchTemplate: 'my-linux-template',
  windows: { launchTemplate: 'my-windows-template', imageId: 'ami-0123456789abcdef0', readyTimeoutMs: 900_000 },
});
```

- A launch template made for Windows is the safe choice: a Linux template's root volume is often smaller than a Windows AMI needs (30 GiB), and its user data is ignored on Windows. The instance profile still needs `AmazonSSMManagedInstanceCore`.
- Commands are Windows PowerShell 5.1 scripts run through `AWS-RunPowerShellScript` as SYSTEM. A command's exit code is its last native program's, else 1 when its last statement failed. Large output spills to `C:\ProgramData\computesdk-ssm\` (SYSTEM and Administrators only) and is read back as on Linux. S3 output keys use the `awsrunPowerShellScript` plugin path.
- `background: true` starts the command through `Win32_Process.Create`, so it outlives the SSM command.
- `filesystem` works through PowerShell. Streaming callbacks and `startProcess` need a POSIX shell and throw on Windows.
- `getById` and `list` know a Windows instance from EC2's `Platform`. Windows boots take minutes: `windows.readyTimeoutMs` defaults to 15 minutes. AWS bills the Windows license per second, one-minute minimum.

## Testing

```bash
pnpm test   # unit tests (mocked AWS)

# real AWS: any Ec2Config as JSON
AWS_EC2_INTEGRATION_CONFIG='{"launchTemplate":"my-template","region":"us-east-2","instanceType":"m7a.large"}' pnpm test
```
