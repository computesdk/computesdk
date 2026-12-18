---
description: >-
  Set up the HopX provider for ComputeSDK, configure your API key, and create
  sandboxes to run commands.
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

# HopX

{% embed url="https://www.computesdk.com/benchmarks/sandboxes/hopx/" %}

HopX provider for ComputeSDK

## Installation & Setup

```bash
npm install @computesdk/hopx
```

Add your HopX credentials to a `.env` file:

```bash
HOPX_API_KEY=your_hopx_api_key
```

## Usage

```typescript
import { hopx } from '@computesdk/hopx';

const compute = hopx({
  apiKey: process.env.HOPX_API_KEY,
});

// Create sandbox
const sandbox = await compute.instances.create();

// Run a command
const result = await sandbox.runCommand('echo "Hello from HopX!"');
console.log(result.stdout); // "Hello from HopX!"

// Clean up
await sandbox.destroy();
```

### Configuration Options

```typescript
interface HopxConfig {
  /** HopX API key - if not provided, will use HOPX_API_KEY env var */
  apiKey?: string;
  /** Execution timeout in milliseconds */
  timeout?: number;
  /** Template name for sandbox creation (e.g. 'code-interpreter') */
  template?: string;
  /** Base API URL for custom/staging environments */
  baseURL?: string;
}
```

### Lifetime

A sandbox runs until destroyed unless created with `timeout`, which HopX turns into an auto-kill in whole seconds. `instance.extendLifetime(ms)` moves that timeout `ms` later (rounded up to whole seconds) and leaves a sandbox without a timeout alone. `getExpiresAt()` reads the expiry (now plus `getTimeToExpiry()`) fresh, `null` when there is no deadline.
