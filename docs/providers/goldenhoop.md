---
description: >-
  GoldenHoop provider for ComputeSDK - self-hosted Linux sandboxes with command
  execution and workspace files.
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

# GoldenHoop

[GoldenHoop](https://github.com/mark0-cn/GoldenHoop) serves isolated Linux
workspaces on infrastructure you operate. The ComputeSDK adapter connects to your
GoldenHoop server using its HTTP API.

## Installation & setup

```bash
npm install computesdk @computesdk/goldenhoop
```

Set `GOLDENHOOP_ENDPOINT` to the API base URL, `GOLDENHOOP_API_TOKEN` to your
Bearer token, `GOLDENHOOP_PROFILE` to an available profile, and
`GOLDENHOOP_IMAGE` to an image approved for that profile. Use HTTPS for remote
servers. A local server can use `http://127.0.0.1:18080`.

## Usage

```typescript
import { compute } from 'computesdk';
import { goldenhoop } from '@computesdk/goldenhoop';

const client = compute({ provider: goldenhoop() });
const sandbox = await client.instances.create();
try {
  const result = await sandbox.runCommand('node -v');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

Use an image that has Node.js installed for the example. The adapter supports
foreground shell commands, live stdout and stderr, and files under `/workspace`.
Lifecycle and command timeouts use whole seconds, supplied in milliseconds.
See the [adapter README](https://github.com/computesdk/computesdk/tree/main/packages/goldenhoop)
for capability limits and test setup.
