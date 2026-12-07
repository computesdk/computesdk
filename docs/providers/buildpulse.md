---
description: >-
  BuildPulse provider for ComputeSDK - private Linux microVMs for AI agents,
  started from the same image as BuildPulse's GitHub Actions runners.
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

# BuildPulse

[BuildPulse](https://buildpulse.io) provider for ComputeSDK - private Linux microVMs for AI agents, started from the same image as BuildPulse's GitHub Actions runners, so an agent runs a repository's tests the way its CI does.

## Installation & Setup

```bash
npm install @computesdk/buildpulse
```

Create an API token with the `sandbox:write` scope in your BuildPulse organization's settings, and add it to a `.env` file:

```bash
BUILDPULSE_API_KEY=bp_your_token
```

## Usage

```typescript
import { buildpulse } from '@computesdk/buildpulse';

const compute = buildpulse({
  apiKey: process.env.BUILDPULSE_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command (it waits for the sandbox to be ready)
const result = await sandbox.runCommand('echo "Hello from BuildPulse!"');
console.log(result.stdout);

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface BuildPulseConfig {
  /** BuildPulse API token (bp_..., sandbox:write scope) - if not provided, will use BUILDPULSE_API_KEY env var */
  apiKey?: string;
  /** API base URL - if not provided, will use BUILDPULSE_API_URL, then https://platform.buildpulse.io */
  baseUrl?: string;
}
```

## Sizes

One size, `x64-2x` (2 vCPU / 4096 MiB / 20 GiB disk): `instances.create({ sizeClass: 'md' })` selects it. Other standard tiers are `unsupported`. See [Sandbox sizes](../reference/sizes.md).

## Limitations

- `getUrl()` is not supported (no exposed ports yet).
- Command output is returned when the command finishes; there is no streaming.
- Beta limits per organization: 10 sandboxes running at once, 30 creates a minute.
