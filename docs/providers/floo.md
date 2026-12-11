---
description: >-
  Floo provider for ComputeSDK - isolated cloud sandboxes for agents, with
  command execution, filesystem access, and HTTPS port tunnels.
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

# Floo

[Floo](https://getfloo.com) provider for ComputeSDK - isolated cloud sandboxes for agents, with command execution, filesystem access, and HTTPS port tunnels. Floo is a platform where agents build and run production web apps (hosting, Postgres, auth, scheduled jobs and storage); this adapter runs ComputeSDK sandboxes on Floo's sandbox API.

## Installation & Setup

```bash
npm install @computesdk/floo
```

Add your Floo API key to a `.env` file:

```bash
FLOO_KEY=your_floo_api_key
```

Get your API key at [getfloo.com](https://getfloo.com). Set `FLOO_ORG_ID` to choose the organization sandboxes are created in; without it, Floo picks one for the key.

## Usage

```typescript
import { floo } from '@computesdk/floo';

const compute = floo({
  apiKey: process.env.FLOO_KEY,
});

// Create sandbox (default image: python:3.12-slim-trixie)
const sandbox = await compute.instances.create();

// Or start from another container image
const sandbox2 = await compute.instances.create({
  templateId: 'node:22-slim',
});

// Run a command
const result = await sandbox.runCommand('echo "Hello from Floo!"');
console.log(result.stdout); // "Hello from Floo!"

// Work with files
await sandbox.filesystem.writeFile('/tmp/hello.py', 'print("Hello World")');
const content = await sandbox.filesystem.readFile('/tmp/hello.py');

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface FlooConfig {
  /** Floo API key - if not provided, will use FLOO_KEY (or FLOO_API_KEY) env var */
  apiKey?: string;
  /** Base URL for the Floo API (default: https://api.getfloo.com, or FLOO_API_URL) */
  baseUrl?: string;
  /** Organization id to act in (or FLOO_ORG_ID); Floo picks one for the key otherwise */
  orgId?: string;
  /** Name of the Floo app sandboxes are created under (default: 'computesdk') */
  appName?: string;
  /** Default container image tag or Dockerfile text for new sandboxes */
  image?: string;
  /** Ports to expose through Floo tunnels at create time, so getUrl can resolve them */
  ports?: number[];
}
```

Sandboxes start from a container image: `image`/`templateId` accept any registry tag or Dockerfile text, and a Floo filesystem snapshot id (`im-...`) can be passed as `templateId`/`snapshotId`. The first build of an image can take minutes; later creates reuse it. Ports are tunneled only when declared at create time, so list them in `ports` if you need `getUrl`.
