---
description: >-
  PC Place provider for ComputeSDK - always-on Linux VMs with their own kernel,
  pause/resume with memory, a desktop, and public HTTPS port URLs.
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

# PC Place

[PC Place](https://pc.place) provider for ComputeSDK. Always-on Linux VMs for AI agents. Each PC is a full virtual machine with its own kernel: Ubuntu 24.04 with sudo, systemd, Docker and Chrome. It also has SSH, a desktop a person can watch and take over, and every web port public over HTTPS.

## Installation & Setup

```bash
npm install @computesdk/pcplace
```

Put your PC Place API token in a `.env` file. An account's token (`pcp_...`) comes with its first PC, on the page after checkout and in the welcome email. See [PC Place for AI agents](https://pc.place/docs/agents.md).

```bash
PCPLACE_API_KEY=pcp_your_token
```

## Usage

```typescript
import { pcplace } from '@computesdk/pcplace';

const compute = pcplace({ apiKey: process.env.PCPLACE_API_KEY });

const pc = await compute.instances.create({ sizeClass: 'md' }); // 2 vCPU / 4 GB, ready in about 40 s
const result = await pc.runCommand('uname -a');
console.log(result.stdout);

await pc.filesystem.writeFile('/home/pc/hello.txt', 'hi');
await pc.runCommand('python3 -m http.server 8000', { background: true });
console.log(await pc.getUrl({ port: 8000 })); // https://8000-<name>.on.pc.place

await pc.pause();  // memory and disk kept; a paused PC pays only for storage
await pc.resume(); // back where it was, in seconds

await pc.destroy();
```

## Configuration

| Option | Type | Default | What it does |
|---|---|---|---|
| `apiKey` | `string` | `PCPLACE_API_KEY` | The account's `pcp_` API token. |
| `apiUrl` | `string` | `PCPLACE_API_URL`, else `https://api.pc.place` | The API's base URL. |
| `size` | `string` | the API's default, `8gb` | Size of a new PC when `create` gets no `sizeClass` or `size`: `1gb`, `2gb`, `4gb`, `8gb`, `16gb` or `32gb`. |
| `readyTimeoutMs` | `number` | `300000` | How long `create` and `resume` wait for the PC to be ready. |

## Sizes

| `sizeClass` | PC Place size | vCPU / RAM / disk |
|---|---|---|
| `xs` | `1gb` | 1 / 1 GB / 10 GB |
| `sm` | `2gb` | 1 / 2 GB / 20 GB |
| `md` | `4gb` | 2 / 4 GB / 30 GB |
| `lg` | `16gb` | 4 / 16 GB / 100 GB |
| `xl` | `32gb` | 8 / 32 GB / 200 GB |

`8gb` (2 vCPU / 8 GB / 50 GB) is available as the native `size`. `2xl` and `3xl` are unsupported. Prices are at https://pc.place: billed by the minute, never more than the monthly price.

## Behaviour

- **Lifetime.** A PC has no idle timeout and no maximum lifetime. It runs, and is billed, until you pause or delete it. `timeout` on create has nothing to set.
- **Commands.** Commands run as the user `pc` in a bash login shell, in `/home/pc` unless `cwd` is given. One command can run for up to 600 s on the API. Node's `fetch` stops waiting after 300 s, so use `background: true` for longer jobs. Background commands are detached, and their output is discarded. Output over 1 MiB per stream is cut.
- **Environment.** `envs` on create are added to `~/.profile`, so every later command sees them. `env` on a command applies to that command only.
- **Ports.** Every port is public at `https://<port>-<name>.on.pc.place`. There are no private port URLs, so add your own login for a private app.
- **Pause and resume.** Pause keeps memory and disk, and resume returns the PC with its processes still running. `resume` waits until the PC runs commands again.
- **Not supported.** Templates and snapshots on create. (The API's `fork` copies a PC; it isn't exposed here.)
