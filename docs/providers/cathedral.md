---
description: >-
  Cathedral provider for ComputeSDK - hardware-encrypted AMD SEV-SNP Linux
  sandboxes with signed receipts, pause/resume, and 50 GiB included disk.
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

# Cathedral

[Cathedral](https://cathedral.computer) provider for ComputeSDK — hardware-encrypted AMD SEV-SNP Linux sandboxes with cryptographic execution receipts, memory-preserving pause/resume, and 50 GiB included disk.

## Sizes

`instances.create({ sizeClass })` maps ComputeSDK standard sizes to Cathedral sealed pool templates:

- `sm` → `sealed-1x2` (1 vCPU / 2 GiB / 50 GiB disk)
- `md` → `sealed-2x4` (2 vCPU / 4 GiB / 50 GiB disk, default)
- `lg` → `sealed-4x8` (4 vCPU / 8 GiB / 50 GiB disk)
- `xl` → `sealed-8x16` (8 vCPU / 16 GiB / 50 GiB disk)

Native `sealed-6x12` (6 vCPU / 12 GiB) and `sealed-12x24` (12 vCPU / 24 GiB) shapes are also available via `templateId` or `cpu`/`memoryMiB`.

## Installation & Setup

```bash
npm install @computesdk/cathedral
```

Set your Cathedral API key:

```bash
export CATHEDRAL_API_KEY="cat_sk_..."
```

## Usage

```typescript
import { cathedral } from '@computesdk/cathedral';

const compute = cathedral({
  apiKey: process.env.CATHEDRAL_API_KEY,
});

const sandbox = await compute.instances.create({ sizeClass: 'md' });

try {
  const result = await sandbox.runCommand('echo "Hello from Cathedral!"');
  console.log(result.stdout);
} finally {
  await sandbox.destroy();
}
```

## Configuration Options

```typescript
interface CathedralConfig {
  /** Cathedral API key - defaults to CATHEDRAL_API_KEY env var */
  apiKey?: string;
  /** API base URL - defaults to CATHEDRAL_API_BASE or https://cathedral.computer */
  baseUrl?: string;
  /** Optional team UUID - defaults to CATHEDRAL_TEAM_ID */
  teamId?: string;
  /** Default sealed template (default: 'sealed-2x4') */
  template?: string;
  /** Optional default OCI container image */
  image?: string;
  /** Default outbound network mode: 'internet' | 'deny_all' | 'allowlist' */
  network?: 'deny_all' | 'internet' | 'allowlist';
  /** Allowed hosts/CIDRs when network is 'allowlist' */
  egressAllowlist?: string[];
  /** Default sandbox lifetime in ms */
  timeout?: number;
  /** Explicit per-sandbox spend cap in USD (defaults to >=24h coverage when timeout is set) */
  maxSpendUsd?: string | number;
  /** Restrict placement to Cathedral-operated sealed hosts */
  ownHostsOnly?: boolean;
}
```

## Lifetimes & Spend Caps

- When `timeout` is omitted, Cathedral creates the sandbox with no stop timer (`keep_alive`) and no per-sandbox `max_spend_usd` limit (unless `maxSpendUsd` is explicitly configured).
- When `timeout` is set, Cathedral requires `max_spend_usd` at creation time and `POST /v1/sandboxes/{id}/lifetime` does not modify `max_spend_usd`. If `maxSpendUsd` is omitted, the provider sizes `max_spend_usd` to cover at least 24 hours (or `timeout`, if longer) at the template's hourly rate with 25% headroom so `extendLifetime()` can extend short-timeout sandboxes without hitting an initial-window spend cap. Pass `maxSpendUsd` explicitly for a tighter cap or extensions beyond 24 hours.

## Links

- [Cathedral](https://cathedral.computer)
- [Cathedral OpenAPI specification](https://cathedral.computer/openapi.json)
