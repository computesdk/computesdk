# @computesdk/launchverse

LaunchVerse Orbit browser provider for ComputeSDK. Warm-pooled cloud Google Chrome sessions over CDP via [LaunchVerse](https://launchverse.app).

```bash
npm install @computesdk/launchverse
```

```ts
import { launchverse } from '@computesdk/launchverse';
import { chromium } from 'playwright-core';

const lv = launchverse({ apiKey: process.env.LAUNCHVERSE_API_KEY });

const session = await lv.session.create({
  viewport: { width: 1920, height: 1080 },
});
const browser = await chromium.connectOverCDP(session.connectUrl!);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');

await lv.session.destroy(session.sessionId);
```

## Config

| option | env | default |
|---|---|---|
| `apiKey` | `LAUNCHVERSE_API_KEY` | — (required) |
| `baseUrl` | `LAUNCHVERSE_API_URL` | `https://launchverse.app` |
| `region` | — | auto |

## Capabilities

- **Instant Warm-Pool CDP Sessions:** `POST /api/v1/browsers` returns a signed `wss://` CDP URL (`connectUrl`) inline in one request, with async teardown on `destroy()`.
- **Persistent Encrypted Profiles:** `provider.profile.create/get/list/delete` and `session.create({ profileId })` persist cookies and storage across runs (AES-256-GCM + zstd).
- **Downloads & File Transfer:** `fetchSessionDownloads()` and `downloadSessionFile()` read files saved to the session's default CDP downloads directory.
- **Logs & Recordings:** `provider.logs.list(sessionId)` and `provider.recording.get(sessionId)`.

Get a Live API key at [developer.launchverse.app](https://developer.launchverse.app).

---

[Browser providers](https://www.computesdk.com/providers/browsers) · [Public benchmarks](https://www.computesdk.com/benchmarks)
