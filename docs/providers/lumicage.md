---
description: >-
  LumiCage provider for ComputeSDK - E2B-compatible sandboxes in Singapore with
  filesystem access, streaming commands, pause/resume, snapshots and per-port
  preview URLs.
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

# LumiCage

[LumiCage](https://lumicage.com) provider for ComputeSDK - E2B-compatible sandboxes in Singapore with filesystem access, streaming commands, pause/resume, snapshots and per-port preview URLs.

LumiCage serves E2B's API, so the adapter wraps the `e2b` SDK and points every call at LumiCage (`lumicage.dev` by default).

## Installation & Setup

```bash
npm install @computesdk/lumicage
```

Add your LumiCage API key to a `.env` file:

```bash
LUMICAGE_API_KEY=your_lumicage_api_key
```

Create the key in the [LumiCage console](https://console.lumicage.com). LumiCage keys start with `e2b_` like E2B's, but `E2B_API_KEY` and `E2B_DOMAIN` are not read, so `@computesdk/e2b` and this adapter can run side by side.

## Usage

```typescript
import { lumicage } from '@computesdk/lumicage';

const compute = lumicage({
  apiKey: process.env.LUMICAGE_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from LumiCage!"');
console.log(result.stdout);

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');
const content = await sandbox.filesystem.readFile('/tmp/hello.py');

// Preview URL for a server on port 3000
const url = await sandbox.getUrl({ port: 3000 }); // https://3000-<id>.lumicage.dev

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface LumiCageConfig {
  /** LumiCage API key - if not provided, will use LUMICAGE_API_KEY */
  apiKey?: string;
  /** Domain - if not provided, will use LUMICAGE_DOMAIN, then lumicage.dev */
  domain?: string;
  /** Template to boot per standard sizeClass (defaults to platform public `base-xs`..`base-xl`) */
  sizeTemplates?: Partial<Record<InstanceSizeClass, string>>;
  /** Sandbox timeout in milliseconds */
  timeout?: number;
  /** 'base' or 'pro': declares that plan's maximum lifetime */
  lifetimePlan?: 'base' | 'pro';
}
```

## Standard sizes

A LumiCage template fixes CPU and memory. `sizeClass` boots the platform-provided public `base-*` templates by default:

| `sizeClass` | Template | vCPU / Memory | Plan |
| --- | --- | --- | --- |
| `xs` | `base-xs` | 1 vCPU / 1 GiB | Base & Pro |
| `sm` | `base-sm` | 1 vCPU / 2 GiB | Base & Pro |
| `md` | `base-md` | 2 vCPU / 4 GiB | Base & Pro |
| `lg` | `base-lg` | 4 vCPU / 8 GiB | Base & Pro |
| `xl` | `base-xl` | 8 vCPU / 16 GiB | Pro only (rejected on Base) |

Override any tier via `sizeTemplates`. `2xl` and `3xl` are `unknown` unless mapped in `sizeTemplates`. `sizeClass` with `templateId` or `snapshotId` is `unsupported`, and with native `cpuCount` or `memoryMB` is a `conflict`. `xl` requires a Pro account and is rejected by LumiCage on Base accounts (which cap at 4 vCPU / 8 GiB). You can also build custom templates with the E2B SDK's `Template.build()` or the E2B CLI (`E2B_DOMAIN=lumicage.dev`).

## Lifetime

A sandbox lives 300,000 ms by default (`timeout`). `instance.extendLifetime(ms)` moves its current end time `ms` later. The declared maximum is Base's 1 hour; set `lifetimePlan: 'pro'` to declare Pro's 24 hours. A `timeout` is sent as given either way. `getExpiresAt()` returns the current deadline, read fresh (`null` when there is none).

## Limitations

- No volumes yet.
- One region: Singapore.
