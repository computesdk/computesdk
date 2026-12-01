---
description: >-
  Briq provider for ComputeSDK - sandboxes on microVMs with commands, files,
  previews and interactive processes.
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

# Briq

[Briq](https://briq.cloud) provider for ComputeSDK - sandboxes on microVMs with commands, files, previews and interactive processes.

## Start with the router

[Install the CLI](../getting-started/installation.md#cli), then create a sandbox pinned to Briq:

```bash
compute new briq
```

Run commands with `compute exec`, and clean up with `compute destroy`. Sandboxes keep running, and billing, until destroyed. See [Start on a provider](getting-started.md) for the full walkthrough, and [routing](../guides/routing.md) to use your own Briq key.

To call Briq directly from your own code with your own credentials, use the adapter package below.

## Installation & Setup

```bash
npm install @computesdk/briq
```

Create an API key on the **Agents** page of the [Briq dashboard](https://app.briq.cloud), then add it to a `.env` file:

```bash
BRIQ_API_KEY=your_briq_api_key
```

Node 22.6 or later is required.

## Usage

```typescript
import { briq } from '@computesdk/briq';

const compute = briq({
  apiKey: process.env.BRIQ_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from Briq!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Files

```typescript
await sandbox.filesystem.writeFile('/workspace/hello.txt', 'hi');
const text = await sandbox.filesystem.readFile('/workspace/hello.txt');
```

### Interactive processes

```typescript
const job = await sandbox.startProcess('cat', { stdin: true });
await job.write('hello\n');
await job.closeStdin();
console.log(await job.wait({ timeout: 5000 }));
```

### Preview URL

```typescript
const url = await sandbox.getUrl({ port: 3000 });
```

The URL is private: it carries its own credential. An instance has one preview, so a new port replaces the old one.

### Configuration Options

```typescript
interface BriqConfig {
  /** Briq API key - if not provided, will use BRIQ_API_KEY env var */
  apiKey?: string;
  /** API address - if not provided, will use BRIQ_API_URL, then https://api.briq.cloud */
  baseUrl?: string;
  /** Custom HTTP transport. It must honor AbortSignal */
  fetch?: typeof fetch;
}
```

### Create options

| Option | Notes |
|---|---|
| `name` | Lowercase letters, digits and hyphens, 32 characters at most |
| `envs` | Stored encrypted by Briq, as literal values. Fails `unsupported` if the Briq API does not support literal environment values |
| `metadata` | A JSON object, 1024 characters serialized |
| `directory` | Absolute working directory. Default `/workspace` |
| `sizeClass` | `sm`, `md`, `lg` or `xl`. See Sizes |
| `signal` | Cancels creation |

Other options (`timeout`, `image`, templates, snapshots, `resources`, `volumes`, `egress`) are refused before anything is created.

## Sizes

| `sizeClass` | Briq size |
|---|---|
| `sm` | `small` (the default) |
| `md` | `medium` |
| `lg` | `large` |
| `xl` | `xlarge` |

`xs` and `2xl` have no Briq size: they fail with `unsupported` before any request. Your Briq plan decides which sizes you can use.

## Limitations

- `runCommand` with `background: true` starts the command detached and returns exit code 0. Its output is discarded and it has no handle: use `startProcess` to read, wait for or stop a process. A detached command does not keep the instance awake; a long one needs a longer `sleep`.
- Command timeout is 30 seconds by default and one hour at most. Output is limited to 8 MiB.
- Files are UTF-8 text. Directory listings refuse symbolic links.
- No templates, snapshots or volumes.
- Each instance has its own network, so instances cannot reach each other by name.
- Instances run the Briq sandbox image, Linux amd64, on Briq's `small` size unless you pass a `sizeClass`. `resources` is refused.
