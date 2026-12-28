# @computesdk/cathedral

Cathedral provider for [ComputeSDK](https://www.computesdk.com) — hardware-encrypted AMD SEV-SNP Linux sandboxes with signed execution receipts, memory-preserving pause/resume, and 50 GiB included disk.

## Installation

```bash
npm install computesdk @computesdk/cathedral
```

## Setup

1. Create an API key at [cathedral.computer](https://cathedral.computer)
2. Set `CATHEDRAL_API_KEY` in your environment:

```bash
export CATHEDRAL_API_KEY="cat_sk_..."
```

## Quick Start

```typescript
import { cathedral } from '@computesdk/cathedral';

const compute = cathedral({
  apiKey: process.env.CATHEDRAL_API_KEY,
});

const sandbox = await compute.sandbox.create({
  sizeClass: 'md', // sealed-2x4 (2 vCPU / 4 GiB / 50 GiB disk)
});

try {
  const result = await sandbox.runCommand('echo "Hello from AMD SEV-SNP!"');
  console.log(result.stdout);

  await sandbox.filesystem.writeFile('/work/hello.txt', 'sealed content');
  console.log(await sandbox.filesystem.readFile('/work/hello.txt'));
} finally {
  await sandbox.destroy();
}
```

## Sizes

| ComputeSDK `sizeClass` | Cathedral `template` | vCPU | RAM | Included Disk | Rate |
|---|---|---|---|---|---|
| `sm` | `sealed-1x2` | 1 | 2 GiB | 50 GiB | $0.005/hr |
| `md` (default) | `sealed-2x4` | 2 | 4 GiB | 50 GiB | $0.01/hr |
| `lg` | `sealed-4x8` | 4 | 8 GiB | 50 GiB | $0.02/hr |
| — | `sealed-6x12` | 6 | 12 GiB | 50 GiB | $0.03/hr |
| `xl` | `sealed-8x16` | 8 | 16 GiB | 50 GiB | $0.04/hr |
| — | `sealed-12x24` | 12 | 24 GiB | 50 GiB | $0.06/hr |

## Features

- **AMD SEV-SNP hardware isolation** with signed guest receipts (`receiptId` / `receiptUrl` in `getInfo().metadata`)
- **Sync & long-running commands** (`POST /v1/sandboxes/{id}/exec` up to 45 s; automatically upgrades to `POST /v1/sandboxes/{id}/execs` long-poll up to 4 hours)
- **Filesystem operations** (native `/v1/sandboxes/{id}/files` under `/work`, shell fallback everywhere else)
- **Memory-preserving pause & resume** (`sandbox.pause()` / `sandbox.resume()`)
- **Lifetime extensions** (`sandbox.extendLifetime(ms)`)
- **Network modes**: `internet` (default in ComputeSDK), `deny_all`, or `allowlist` (`egressAllowlist`)

## Lifetimes & Spend Caps

- **No `timeout` (default):** Cathedral creates the sandbox without a stop timer (`keep_alive`) and without a per-sandbox `max_spend_usd` cap (unless `maxSpendUsd` is explicitly set).
- **With `timeout`:** Cathedral requires `max_spend_usd` on creation and its `POST /v1/sandboxes/{id}/lifetime` endpoint cannot raise `max_spend_usd` afterward. When `maxSpendUsd` is omitted, the provider automatically sizes `max_spend_usd` to cover `Math.max(timeout, 24h)` at the template's hourly rate (with 25% headroom) so `extendLifetime()` works reliably for short-timeout sandboxes. Pass `maxSpendUsd` explicitly if you want a tighter cap or plan to extend beyond 24 hours.

## Configuration

```typescript
interface CathedralConfig {
  /** Cathedral API key (fallback: CATHEDRAL_API_KEY) */
  apiKey?: string;
  /** API base URL (fallback: CATHEDRAL_API_BASE / https://cathedral.computer) */
  baseUrl?: string;
  /** Optional team UUID (fallback: CATHEDRAL_TEAM_ID) */
  teamId?: string;
  /** Default sealed size template (default: 'sealed-2x4') */
  template?: string;
  /** Optional default OCI container image (e.g. 'node:22') */
  image?: string;
  /** Default network mode: 'internet' | 'deny_all' | 'allowlist' (default: 'internet') */
  network?: 'deny_all' | 'internet' | 'allowlist';
  /** Allowed hostnames/CIDRs when network is 'allowlist' */
  egressAllowlist?: string[];
  /** Default sandbox lifetime in ms (omit for no stop timer) */
  timeout?: number;
  /** Explicit per-sandbox spend cap in USD (defaults to >=24h coverage when timeout is set) */
  maxSpendUsd?: string | number;
  /** Restrict placement to Cathedral-operated sealed hosts */
  ownHostsOnly?: boolean;
}
```

## License

MIT
