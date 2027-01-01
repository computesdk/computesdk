# @computesdk/codewire-browser

Codewire browser provider for ComputeSDK — isolated Cloud Hypervisor Chromium sessions over an authenticated CDP WebSocket gateway.

## Installation

```bash
pnpm add @computesdk/codewire-browser playwright-core
```

## Quick Start

```typescript
import { chromium } from 'playwright-core';
import { codewireBrowser } from '@computesdk/codewire-browser';

const cw = codewireBrowser({
  apiKey: process.env.CODEWIRE_API_KEY,
  // Optional: auto-discovered from the API key when omitted
  organizationId: process.env.CODEWIRE_ORGANIZATION_ID,
});

const session = await cw.session.create({
  viewport: { width: 1280, height: 720 },
  timeout: 300,
});

const browser = await chromium.connectOverCDP(session.connectUrl!);
try {
  const page = browser.contexts()[0]!.pages()[0]!;
  await page.goto('https://example.com');
  console.log(await page.title());
} finally {
  await browser.close().catch(() => {});
  await session.destroy();
}
```

## Configuration

| Option | Env Fallback | Default | Description |
| --- | --- | --- | --- |
| `apiKey` | `CODEWIRE_API_KEY` | — | Required Codewire API key (`cw_...`). |
| `organizationId` | `CODEWIRE_ORGANIZATION_ID`, `CODEWIRE_ORG_ID` | Auto-discovered | Codewire organization ID. Auto-discovered from `OrganizationService/ListOrganizations` when omitted. |
| `apiUrl` | `CODEWIRE_API_URL`, `CODEWIRE_SERVER_URL` | `https://codewire.sh` | Codewire API base URL (`https://`, or `http://` for localhost). |
| `headless` | — | `true` | Default headless mode for created sessions. |
| `timeout` | — | `90000` (create) / `30000` (other) | Per-call HTTP deadline in milliseconds. |

## Supported Session Options

- `viewport` (`{ width, height }`) — sets Chromium's initial window size (`320..3840` x `240..2160`).
- `timeout` — session auto-destroy TTL in seconds (`60..86400`, default `900`).
- `keepAlive: true` — defaults TTL to `3600` seconds when `timeout` is omitted.
- `userMetadata` — stored as environment labels on the underlying browser session.
- `proxies` — supports a single unauthenticated custom proxy (`{ type: 'custom', server: 'http://...' }`); managed proxy types and authenticated custom proxies emit a one-time warning and fall back to default egress.

Unsupported optional fields (`stealth: true`, `recording: true`, `logging: true`, `profileId`, `extensionIds`, `region`, `saveDownloads: true`, `keepAlive: false`) emit a one-time warning and are ignored.
