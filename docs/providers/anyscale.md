---
description: >-
  Anyscale Sandboxes provider for ComputeSDK - Firecracker microVM sandboxes
  started from a profile of your project's sandbox policy, with streaming exec
  and native file transfer over gRPC.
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

# Anyscale

[Anyscale Sandboxes](https://www.anyscale.com) provider for ComputeSDK - Firecracker microVM sandboxes started from a profile of your project's sandbox policy, which sets the image, CPU, memory, network and timeouts.

## Installation & Setup

```bash
npm install @computesdk/anyscale
```

Apply a sandbox policy to a project and create a sandbox token for it with the Anyscale CLI:

```bash
anyscale sandbox policy apply --config-file sandbox-policy.yaml --project my-project
anyscale sandbox token create --project my-project --expires-in 30d
```

Add the token and your cell's sandbox gateway to a `.env` file:

```bash
ANYSCALE_SANDBOX_TOKEN=your_sandbox_token
ANYSCALE_SANDBOX_ENDPOINT=your_gateway_host:443
ANYSCALE_SANDBOX_PROFILE=default
```

## Usage

```typescript
import { anyscale } from '@computesdk/anyscale';

const compute = anyscale({ profile: 'default' });

// Create a sandbox that lives 10 minutes
const sandbox = await compute.instances.create({ timeout: 10 * 60_000 });

// Run a command
const result = await sandbox.runCommand('echo "Hello from Anyscale!"');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');
const content = await sandbox.filesystem.readFile('/tmp/hello.py');

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface AnyscaleConfig {
  /** Sandbox token - if not provided, will use ANYSCALE_SANDBOX_TOKEN env var */
  token?: string;
  /** The cell's sandbox gateway as host:port, over TLS - if not provided, will use ANYSCALE_SANDBOX_ENDPOINT */
  endpoint?: string;
  /** Profile of the project's sandbox policy - if not provided, ANYSCALE_SANDBOX_PROFILE, then `default` */
  profile?: string;
  /** Sandbox tokens of other projects, by the profile to create with each; every other profile uses `token` */
  profileTokens?: Record<string, string>;
  /** Sandbox lifetime in ms when a create passes no `timeout`; without either, the profile's */
  timeout?: number;
  /** How long a create retries quota, capacity and transport refusals, in ms (default 30 000) */
  createMaxWaitMs?: number;
  /** The most bytes one command's output or one file read may send (default 256 MiB). Past it, the call fails and its command is killed */
  maxResponseBytes?: number;
}
```

## Sizes

`sizeClass` creates from the policy's profile of that name, in place of the config's `profile`:

| `sizeClass` | Profile | vCPU / RAM |
| --- | --- | --- |
| `xs` | `xs` | 1 / 1 GiB |
| `sm` | `sm` | 1 / 2 GiB |
| `md` | `md` | 2 / 4 GiB |
| `lg` | `lg` | 4 / 8 GiB |
| `xl` | `xl` | 8 / 16 GiB |

- Give each profile its size's `cpu.limit` and `memory_mib.limit`. A size the policy has no profile for fails at create time with `POLICY_VIOLATION`.
- `2xl` and `3xl` are `unsupported`, and `sizeClass` with `profile` is a `conflict`. See [Sandbox sizes](../reference/sizes.md).
- For profiles in another project's policy, pass that project's token by profile. `getById` and `destroy` find the project a sandbox is in:

```typescript
const compute = anyscale({ profileTokens: { lg: largeProjectToken, xl: largeProjectToken } });
const sandbox = await compute.instances.create({ sizeClass: 'xl' });
```

## Lifetimes

A profile's `timeouts.lifetime_s` and `timeouts.exec_max_s` are at most 86 400 s, so the adapter declares a 24-hour lifetime and command limit. A `timeout` can only shorten the profile's: a create that asks for more than its profile allows throws `InstanceLifetimeError` (`insufficient`), and a command stops at the profile's `exec_max_s`. To take jobs up to 24 hours, give the profile `timeouts: { lifetime_s: 86400, exec_max_s: 86400 }`.

## Limitations

- No `list` or `getUrl`: the API has no calls for them yet.
- `getById` reaches a sandbox from any process with a token of its project; a create's `envs` apply only in the process that created it.
- No templates, snapshots, pause/resume or lifetime extension.
