---
description: >-
  GMI Cloud provider for ComputeSDK - sandboxes from your GMI templates or
  snapshots, with native commands and files, port URLs, pause/resume with
  memory kept and durable snapshots.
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

# GMI Cloud

[GMI Cloud](https://www.gmicloud.ai) provider for ComputeSDK. GMI Sandbox (Agentbox) runs isolated sandboxes launched from your own templates or snapshots, with commands and file transfer on each sandbox's own data plane, public port URLs, pause/resume that keeps memory and running processes, and durable snapshots. The adapter calls the [GMI Sandbox REST API](https://docs.gmicloud.ai/agentbox-api/sandbox/overview) directly, the same API the official `gmi-sandbox-sdk` uses.

## Installation & Setup

```bash
npm install @computesdk/gmi
```

Create a compute API key in the [GMI Cloud Console](https://console.gmicloud.ai): in the **Compute** panel, open **Access** → **API Keys** and click **Create API key**. A sandbox launches from a template (or a ready snapshot) in your organization: register one in the Console, or build one with the API or the Python SDK, and use its ID.

```bash
GMI_SANDBOX_API_KEY=your_gmi_api_key
GMI_SANDBOX_TEMPLATE_ID=your_template_id
# Optional: the data center (IDC) to create in; without it GMI uses your organization's default
GMI_SANDBOX_IDC_NAME=us-central-iowa16
```

## Usage

```typescript
import { gmi } from '@computesdk/gmi';

const compute = gmi({
  apiKey: process.env.GMI_SANDBOX_API_KEY,
  templateId: process.env.GMI_SANDBOX_TEMPLATE_ID,
});

const sandbox = await compute.instances.create({ timeout: 30 * 60_000 }); // lives for 30 minutes
const result = await sandbox.runCommand('python3 --version');
console.log(result.stdout);

await sandbox.filesystem.writeFile('/tmp/hello.txt', 'hi');
await sandbox.runCommand('python3 -m http.server 8000', { background: true, cwd: '/tmp' });
console.log(await sandbox.getUrl({ port: 8000 })); // https://8000-<sandbox_key>.<domain>

await sandbox.pause();  // disk, memory and running processes kept
await sandbox.resume(); // continues where it was

await sandbox.destroy();
```

### Snapshots

```typescript
const snapshot = await compute.snapshot.create(sandbox.instanceId, { name: 'agent-base' });
await compute.snapshot.waitUntilReady(snapshot.id);
const worker = await compute.instances.create({ snapshotId: snapshot.id });
```

## Configuration

| Option | Type | Default | What it does |
|---|---|---|---|
| `apiKey` | `string` | `GMI_SANDBOX_API_KEY` | GMI Cloud compute API key. |
| `templateId` | `string` | `GMI_SANDBOX_TEMPLATE_ID` | Template a sandbox launches from when `create` gets no `templateId` or `snapshotId`. |
| `idcName` | `string` | `GMI_SANDBOX_IDC_NAME`, else the organization's default IDC | Data center new sandboxes are created in. Templates belong to one IDC. |
| `baseUrl` | `string` | `GMI_SANDBOX_BASE_URL`, else `https://console.gmicloud.ai/api/v2` | Control-plane base URL. |
| `timeout` | `number` | `300000` | Sandbox lifetime in ms when `create` gets no `timeout`. |
| `readyTimeoutMs` | `number` | `300000` | How long `create` and `resume` wait for the sandbox to run, and `pause` for it to be paused. |

On `create`, `templateId` or `snapshotId` picks the source, `timeout` sets the lifetime, `envs` become the sandbox's environment variables, `metadata` is stored as GMI metadata (values as strings), and `idcName` and `product` (a catalog SKU such as `gmi.sandbox.large`, where the IDC allows it) pass through.

## Behaviour

- **Lifetime.** `timeout` is sent as the sandbox's time to live in seconds, rounded up; GMI's default is 5 minutes and its maximum 24 hours (the limit can differ by IDC). When it runs out the sandbox is deleted. `extendLifetime(ms)` moves the deadline `ms` later and `getExpiresAt()` reads it.
- **Sizes.** CPU, memory and disk come from the template build or snapshot, so `sizeClass` is not mapped.
- **Commands.** Commands run in the data plane's shell (`/bin/sh`), in the template's working directory unless `cwd` is given. One command runs for up to an hour (`execution_timeout_seconds`, 300 s by default); a command that reaches its `timeout` reports exit code 124. The adapter waits up to 25 s in one request, then polls. Output over 1 MiB per stream is cut by GMI. Background commands are detached and their output is discarded.
- **Files.** `readFile` and `writeFile` use the data plane's file API (`writeFile` creates missing parent directories). `mkdir`, `readdir`, `exists` and `remove` run POSIX shell commands. Relative paths resolve against the working directory.
- **Ports.** A port's URL is `https://{port}-{sandbox_key}.{domain}`. Sandboxes are created without GMI's `secure` option, so the URLs are public.
- **Pause and resume.** Pause keeps disk, memory and running processes and stops the lifetime clock; a paused sandbox is kept for 7 days. `pause` waits until the sandbox is `paused`, and `resume` waits until it runs again and fetches a new data-plane token. Not every IDC offers pause.
- **Snapshots.** A snapshot saves the sandbox's filesystem while it keeps running; memory is not kept, and one snapshot can start many sandboxes. It starts as `creating`, so call `snapshot.waitUntilReady(id)` before creating from it. Environment variables are not part of a snapshot.
- **Not supported.** Building templates (use the GMI Console, the API or the Python SDK), streaming output, private port URLs, egress allowlists and the interactive shell.
