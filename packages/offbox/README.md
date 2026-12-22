# @computesdk/offbox

[Offbox](https://offbox.sh) provider for ComputeSDK. An idle
sandbox sleeps with its memory and programs, and wakes on its next command.

The adapter calls Offbox's HTTP API with `fetch`; there is no other dependency.

## Installation

```bash
npm install computesdk @computesdk/offbox
```

Create an API token in the [Offbox dashboard](https://app.offbox.sh) under Settings, then:

```bash
export OFFBOX_API_KEY=htt_your_token
```

## Usage

```typescript
import { offbox } from '@computesdk/offbox';

const compute = offbox({});
const sandbox = await compute.instances.create({ sizeClass: 'md' }); // 2 vCPU / 4 GiB

const result = await sandbox.runCommand('node -v');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hi');
const url = await sandbox.getUrl({ port: 3000 }); // a share link anyone can open

await sandbox.destroy();
```

### Configuration

```typescript
interface OffboxConfig {
  /** API token. Falls back to OFFBOX_API_KEY, then OFFBOX_TOKEN. */
  apiKey?: string;
  /** Control plane URL. Falls back to OFFBOX_API_URL, then https://app.offbox.sh. */
  apiUrl?: string;
  /** The project sandboxes are created in, and the only one list() reads. OFFBOX_PROJECT, then `computesdk`. */
  project?: string;
  /** Host pool: `shared` or one of your organisation's own. OFFBOX_POOL; default the token owner's default pool. */
  pool?: string;
  /** Image when a create names none. OFFBOX_IMAGE; default Offbox's workspace image (Ubuntu, git, Node, Python). */
  image?: string;
  /** Sleep after this long idle. Default: Offbox's 15 minutes. */
  idleTimeoutMs?: number;
  /** How long a create or resume waits for the machine, in ms. Default 180000. */
  readyTimeoutMs?: number;
}
```

### Create options

- `sizeClass`: any class from `xs` to `2xl`, as its exact shape. Or Offbox's own `size` (`small` 1/4 GiB,
  `standard` 2/8, `large` 4/16, `xlarge` 8/32), or `cpus` with `memoryMb`; `diskGb` sets the disk (default 40).
- `image` or `templateId`: an OCI image to boot.
- `snapshotId`: a snapshot id or name to start the disk from.
- `envs`: environment variables for every command.
- `name`: the workspace's name, a DNS label. Generated when left out.

## Commands, files and URLs

Each `runCommand` is one request whose output streams back as the command prints, so `onStdout` and
`onStderr` fire live. A command runs in a login shell and is stopped at its `timeout` (default 5 minutes,
at most one hour); a timed-out command returns exit code 124. `background: true` starts it detached.

The filesystem reads and writes through Offbox's file API. Relative paths start at the machine's checkout.

`getUrl({ port })` makes a share link for the port: anyone with it reaches the port, without signing in,
for 30 days or until the sandbox is destroyed. Offbox shows a link once, so the instance keeps the one it
made; `newToken: true` makes a new one and revokes the old.

## Pause and snapshots

`pause()` puts the machine to sleep: memory and disk are saved and it uses no compute. `resume()`, or any
command, wakes it with its programs where they were (`pause.memory: true`).

`snapshot.create(instanceId, { name })` copies the disk while the machine runs on. Memory is not saved: a
sandbox made from it boots cold. One snapshot starts any number of sandboxes. A copy that takes longer
than a minute is pending first; wait with `snapshot.waitUntilReady()`.

## Lifetime

No limit unless asked: without a `timeout` a sandbox runs until it is destroyed. With one, Offbox removes it
that long after it was created, asleep or not (up to 30 days; a longer `timeout` asks for no limit). An idle
sandbox sleeps and wakes on use, which does not pause its `timeout`.

## Limits

- Your plan caps how many machines run at once; past it, a create fails with HTTP 429.
- Sandboxes in sealed pools (machines in your own AWS account where your IAM decides access) take no
  commands or files through the API.
- Network policies are not supported.
