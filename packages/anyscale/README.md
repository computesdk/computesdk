# @computesdk/anyscale

[Anyscale Sandboxes](https://www.anyscale.com) provider for ComputeSDK. Each sandbox is a Firecracker microVM started from a profile of your project's sandbox policy, which sets its image, CPU, memory, network and timeouts. The adapter speaks gRPC (`anyscale.sandbox.v1`) to your cell: creates and terminates go to the sandbox gateway with your sandbox token, and exec and file calls go to the sandbox's session endpoint with a token of its own.

## Installation

```bash
npm install @computesdk/anyscale
```

## Setup

Apply a sandbox policy to a project, then create a sandbox token for it with the Anyscale CLI:

```bash
anyscale sandbox policy apply --config-file sandbox-policy.yaml --project my-project
anyscale sandbox token create --project my-project --expires-in 30d
```

```bash
ANYSCALE_SANDBOX_TOKEN=<the sandbox token>
ANYSCALE_SANDBOX_ENDPOINT=<your cell's sandbox gateway host:port>
# Optional: the policy profile to create from (default: `default`)
ANYSCALE_SANDBOX_PROFILE=default
```

## Usage

```typescript
import { anyscale } from '@computesdk/anyscale';

const compute = anyscale({ profile: 'default' });

const sandbox = await compute.instances.create({ timeout: 10 * 60_000 });

const result = await sandbox.runCommand('echo "Hello from Anyscale!"');
console.log(result.stdout);

// Output streams while the command runs
await sandbox.runCommand('for i in 1 2 3; do echo tick $i; sleep 1; done', {
  onStdout: (chunk) => process.stdout.write(chunk),
});

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hello');
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

await sandbox.destroy();
```

### Configuration

```typescript
interface AnyscaleConfig {
  /** Sandbox token; defaults to ANYSCALE_SANDBOX_TOKEN */
  token?: string;
  /** The cell's sandbox gateway as host:port, always over TLS; defaults to ANYSCALE_SANDBOX_ENDPOINT */
  endpoint?: string;
  /** Profile of the project's sandbox policy; defaults to ANYSCALE_SANDBOX_PROFILE, then `default` */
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

A create also takes `profile` and `image` (the profile's own, or a public one from a repository its `images` lists) as options.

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
- `2xl` and `3xl` are `unsupported`, and `sizeClass` with `profile` is a `conflict`.
- For profiles in another project's policy, pass that project's token by profile. `getById` and `destroy` find the project a sandbox is in:

```typescript
const compute = anyscale({ profileTokens: { lg: largeProjectToken, xl: largeProjectToken } });
const sandbox = await compute.instances.create({ sizeClass: 'xl' });
```

## Lifetimes and limits

- A profile's `timeouts.lifetime_s` and `exec_max_s` are at most 86 400 s, so the adapter declares a 24-hour lifetime and command limit. A create's `timeout` can only shorten the profile's lifetime: when it asks for more, the adapter terminates the new sandbox and throws `InstanceLifetimeError` (`insufficient`). Without a `timeout`, a sandbox lives for its profile's lifetime.
- A command's `timeout` can only shorten the profile's `exec_max_s`. A command that runs out of time exits with 124 and `timedOut: true`; one killed by a signal, with 128 plus the signal; one killed for memory, with 137.
- To route jobs up to 24 hours here, give the profile `timeouts: { lifetime_s: 86400, exec_max_s: 86400 }`.

## Limitations

- Sandboxes can't be listed, and `getUrl` throws: the API has no list or port-exposure calls yet.
- `getById` reaches a sandbox from any process whose token is of the sandbox's project and allows its profile, and returns `null` once it has ended. A create's `envs` apply only in the process that created it.
- `getInfo` always reports `running`, without a call.
- Commands run under `sh -c`; the adapter exports `env` and changes to `cwd` in that script. There is no stdin.
- No templates, snapshots, pause or lifetime extension. `templateId` and `snapshotId` throw.
