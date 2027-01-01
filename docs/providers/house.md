---
description: Run ComputeSDK sandboxes on House Linux VMs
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

# House

[House](https://house.dev) provider for ComputeSDK. Each sandbox is a Linux VM, called a house, with root access and its own disk.

## Installation & Setup

```bash
npm install computesdk @computesdk/house
```

Make an API key with `house keys create` or in the [dashboard](https://app.house.dev), then add it to your `.env` file:

```bash
HOUSE_TOKEN=your_house_api_key
```

## Usage

```typescript
import { house } from '@computesdk/house';

const compute = house({ apiKey: process.env.HOUSE_TOKEN });

const instance = await compute.instances.create({ timeout: 10 * 60_000 });

const result = await instance.runCommand('uname -a');
console.log(result.stdout);

await instance.destroy();
```

### Configuration Options

```typescript
interface HouseConfig {
  /** API key. Falls back to HOUSE_TOKEN */
  apiKey?: string;
  /** Organization ID or name to work in. Falls back to HOUSE_ORG, then your own account */
  organization?: string;
  /** How long a house runs when a create does not say, in ms. House uses 1 hour without it */
  timeout?: number;
  /** How long to wait for a new or resumed house, in ms. 5 minutes by default */
  readyTimeout?: number;
  /** How long to wait for a snapshot to be saved, in ms. 10 minutes by default */
  snapshotTimeout?: number;
  /** House's own fields for every create, such as size, environment or network */
  createOptions?: HouseCreateOptions;
}
```

### Create Options

* `sizeClass`: see [Sizes](#sizes)
* `timeout`: how long the house runs, in ms, 30 days at most
* `snapshotId`: start from a saved snapshot
* `envs`: environment variables for every command
* `size`, `address`, `environment`, `idle_stop_seconds`, `no_auto_stop`, `temporary`, `private`, `network`, `inbound`: passed to House as they are

`image`, `templateId`, `volumes`, `egress` and custom CPU, memory or GPU values throw an error before anything starts.

## Lifetime, pause and resume

A house stops one hour after it starts, unless you set `timeout`. The longest is 30 days. You can extend a running house.

`pause()` stops the house and keeps its disk for at least 14 days. A stopped house costs nothing. After `resume()` the files are there, and memory and running processes are gone.

## Snapshots

A snapshot saves the disk while the house keeps running. You can start any number of houses from one. Saving a snapshot needs [plan 100 or higher](https://docs.house.dev/plans-and-billing), or an account on free hours.

## Sizes

| `sizeClass` | House size | vCPU | Memory |
| --- | --- | --- | --- |
| `md` | `small` | 2 | 4 GiB |
| `lg` | `default` | 4 | 8 GiB |
| `xl` | `large` | 8 | 16 GiB |
| `2xl` | `xlarge` | 16 | 32 GiB |

Without a `sizeClass` you get `default`, or `small` on free hours. Which sizes you can start depends on your [plan](https://docs.house.dev/plans-and-billing). See [Sizes](../reference/sizes.md) for the other providers.

## Notes

* Commands run in `bash`. One that reaches its `timeout` is killed and returns exit code 124 with what it printed.
* `getUrl({ port })` returns a private link that carries its own token. Pass `public: true` for a link anyone can open.
* `writeFile` takes up to 10 MiB. `readFile` has no such limit, and `readdir` lists up to 1,000 entries.
