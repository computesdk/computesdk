# @computesdk/tinyfish

TinyFish browser provider for ComputeSDK. Remote Chrome sessions over CDP via
[TinyBrowser](https://docs.tinyfish.ai/tinybrowser).

```bash
npm install @computesdk/tinyfish
```

```ts
import { tinyfish } from '@computesdk/tinyfish';
import { chromium } from 'playwright-core';

const tf = tinyfish({ apiKey: process.env.TINYFISH_API_KEY });

const session = await tf.session.create();
const browser = await chromium.connectOverCDP(session.connectUrl);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');

await tf.session.destroy(session.sessionId);
```

## Config

| option | env | default |
|---|---|---|
| `apiKey` | `TINYFISH_API_KEY` | — (required) |
| `baseUrl` | `TINYFISH_BROWSER_URL` | `https://api.browser.tinyfish.ai` |

Get a key at [agent.tinyfish.ai/api-keys](https://agent.tinyfish.ai/api-keys).

## Session model

`create()` calls `POST /`, which returns the session's CDP URL; `destroy()`
calls `DELETE /{session_id}`. Session creation typically takes 10 to 30
seconds.

- `timeout` maps to TinyBrowser's inactivity timeout (`timeout_seconds`,
  5 to 86400). It defaults to 300 here, because an unset timeout keeps an
  idle session for the account's maximum. `keepAlive: true` without a
  `timeout` sends 3600. Your plan's maximum caps both.
- `proxies`: omitted or `true` uses the TinyFish residential proxy (US exit by
  default); `false` connects directly; a `residential` entry with
  `geolocation.country` picks the exit country; a `custom` entry routes through
  your own `http(s)` proxy. Other options warn once and are ignored.
- `list()` reads `GET /runs` (the last 30 days) and `getById()` reads
  `GET /usage?session_id=`. TinyBrowser returns the CDP URL only from the
  create call, so `getById()` and `getConnectUrl()` work for sessions created
  by this process. `/runs` can report a session as running for a short while
  after `destroy()`, so this process hides sessions it destroyed for up to
  ten minutes, or until `/runs` reports them ended.

Direct TinyBrowser sessions are isolated: each session starts with fresh
cookies and storage.

---

[Browser providers](https://www.computesdk.com/providers/browsers) · [Public benchmarks](https://www.computesdk.com/benchmarks)
