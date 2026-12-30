---
description: >-
  TestMu Embody provider for ComputeSDK - Ubuntu and macOS desktop machines with
  command execution, file transfer, lifetime extension and access to the screen.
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

# TestMu Embody

[TestMu Embody](https://www.testmuai.com/embody/) provider for ComputeSDK - Ubuntu and macOS desktop machines, leased by the minute.

## Installation & Setup

```bash
npm install computesdk @computesdk/embody
```

Node 22.18 or later is required, as for the Embody SDK.

[Create a TestMu AI account](https://www.testmuai.com/register/?redirectTo=https://embody.lambdatest.com/), then add the username and access key from your account settings to a `.env` file:

```bash
LT_USERNAME=your_username
LT_ACCESS_KEY=your_access_key
```

## Usage

```typescript
import { embody } from '@computesdk/embody';

const compute = embody({
  username: process.env.LT_USERNAME,
  accessKey: process.env.LT_ACCESS_KEY,
});

// Lease an Ubuntu machine
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Embody!"');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.txt', 'Hello');
console.log(await sandbox.filesystem.readFile('/tmp/hello.txt'));

// Release the machine
await sandbox.destroy();
```

Machines use credits for every minute they are held, so call `destroy()` when the work is done.

### macOS with Xcode

```typescript
const mac = await compute.instances.create({ os: 'macos' });
console.log((await mac.runCommand('xcodebuild -version')).stdout);
await mac.destroy();
```

`os: 'macos'` leases `macos-tahoe`. Pass `templateId: 'macos-sequoia'`, or set `template` in the config, for another version.

### Desktop features

`getInstance()` returns the [Embody SDK](https://www.npmjs.com/package/@testmuai/embody-sdk) lease, for what ComputeSDK doesn't cover, such as screenshots and input:

```typescript
const { lease } = sandbox.getInstance();
const shot = await lease.look();
await lease.input.tap(100, 200);
```

### Configuration Options

```typescript
interface EmbodyConfig {
  /** TestMu AI username - defaults to LT_USERNAME */
  username?: string;
  /** TestMu AI access key - defaults to LT_ACCESS_KEY */
  accessKey?: string;
  /** Embody API - defaults to EMBODY_API_URL, then https://embody-api.lambdatest.com */
  baseUrl?: string;
  /** 'ubuntu' (default) or a 'macos-*' template */
  template?: string;
  /** Lifetime in ms when create passes no timeout - defaults to 30 minutes */
  timeout?: number;
  /** End a machine after this many seconds without a call - defaults to its lifetime, up to 4 hours */
  idleTimeoutSeconds?: number;
  /** Your plan, so the declared maximum lifetime is that plan's - 'free', 'builder' or 'team' */
  lifetimePlan?: 'free' | 'builder' | 'team';
}
```

## Limitations

- `timeout` sets the machine's lifetime: 30 minutes by default, at least 60 seconds, and at most 30 minutes on the free plan, 4 hours on Builder and 6 hours on Team. Embody refuses a longer one.
- `extendLifetime()` can't pass the plan's maximum. It throws when Embody gave less time than asked.
- A command runs for at most 10 minutes, and a command that times out returns exit code 124. Start longer work with `background: true` or `startProcess()`.
- Command output is kept up to 1 MiB each for stdout and stderr.
- On Ubuntu, commands run as a regular user without `sudo`.
- Machines have no public ports, so `getUrl()` throws.
- Each template has one fixed machine size, so `sizeClass` is not supported. Snapshots, custom images and volumes are not supported either.
- Only string `metadata` values are kept, as labels (1 KiB in total).
