# @computesdk/house

[House](https://house.dev) provider for ComputeSDK. Each sandbox is a Linux virtual machine, called a house, with root access and its own disk.

## Install

```bash
npm install computesdk @computesdk/house
```

Make an API key with `house keys create` or in the [dashboard](https://app.house.dev), then set it:

```bash
export HOUSE_TOKEN=your_house_api_key
```

## Use

```typescript
import { house } from '@computesdk/house';

const compute = house({});

const instance = await compute.instances.create({ timeout: 10 * 60_000 });

const result = await instance.runCommand('uname -a');
console.log(result.stdout);

await instance.destroy();
```

## Configuration

| Option | Default | |
|---|---|---|
| `apiKey` | `HOUSE_TOKEN` | API key |
| `organization` | `HOUSE_ORG`, then your own account | Organization ID or name to work in |
| `timeout` | 1 hour, set by House | How long a house runs, in ms, when a create does not say. 30 days at most |
| `readyTimeout` | 5 minutes | How long to wait for a new or resumed house, in ms |
| `snapshotTimeout` | 10 minutes | How long to wait for a snapshot to be saved, in ms |
| `createOptions` | | House's own fields for every create: `size`, `address`, `environment`, `from_snapshot`, `idle_stop_seconds`, `no_auto_stop`, `temporary`, `private`, `network`, `inbound` |
| `baseURL` | `HOUSE_API_URL`, then `https://api.house.dev` | Another API address |

It uses House's own SDK, [`@housedev/sdk`](https://www.npmjs.com/package/@housedev/sdk), and needs Node 20.3 or newer. A failed call throws the SDK's `HouseError`, with House's `code` and `status`.

A create takes the fields in `createOptions` too, and its own value wins.

## Sizes

| `sizeClass` | House size | vCPU | Memory | Disk |
|---|---|---|---|---|
| `md` | `small` | 2 | 4 GiB | 55 GB |
| `lg` | `default` | 4 | 8 GiB | 55 GB |
| `xl` | `large` | 8 | 16 GiB | 115 GB |
| `2xl` | `xlarge` | 16 | 32 GiB | 255 GB |

Without a `sizeClass` you get `default`, or `small` on free hours. Which sizes you can start depends on your [plan](https://docs.house.dev/plans-and-billing). A house started from a snapshot takes the size it was saved with, unless you pass a bigger `size`.

## Good to know

- **Pause and resume.** A paused house keeps its disk for at least 14 days and costs nothing. Memory and running processes are gone after a resume.
- **Commands.** They run in `bash`. A command that reaches its `timeout` is killed and returns exit code 124 with whatever it printed.
- **Ports.** `getUrl({ port })` shares the port privately and returns a link that carries its own token. Pass `public: true` for a link that anyone can open. Asking again for a shared port does not change who can open it.
- **Files.** `writeFile` takes up to 10 MiB. `readFile` has no such limit, and `readdir` lists up to 1,000 entries.
- **Snapshots.** They save the disk, and the house keeps running. Saving one needs [plan 100 or higher](https://docs.house.dev/plans-and-billing), or an account on free hours.
- **Not supported.** `image`, `templateId`, `volumes`, `egress` and custom CPU, memory or GPU values throw an error before anything starts.

## Tests

```bash
pnpm test:unit
HOUSE_TOKEN=your_house_api_key pnpm test:integration
```

The integration tests start real houses, which use credit.
