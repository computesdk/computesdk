# @computesdk/embody-browser

TestMu Embody browser provider for ComputeSDK. Cloud Chrome for AI agents on Ubuntu or macOS,
driven over CDP: see [TestMu Embody](https://www.testmuai.com/embody).

```bash
npm install @computesdk/embody-browser
```

```ts
import { embodyBrowser } from '@computesdk/embody-browser';
import { chromium } from 'playwright-core';

const embody = embodyBrowser({
  username: process.env.LT_USERNAME,
  accessKey: process.env.LT_ACCESS_KEY,
});

const session = await embody.session.create();
const browser = await chromium.connectOverCDP(session.connectUrl!, { timeout: 120_000 });
const context = browser.contexts()[0] ?? (await browser.newContext());
const page = context.pages()[0] ?? (await context.newPage());
await page.goto('https://example.com');

await browser.close();
await embody.session.destroy(session.sessionId);
```

## Config

| option         | env                  | default                                          |
| -------------- | -------------------- | ------------------------------------------------ |
| `username`     | `LT_USERNAME`        | (required)                                       |
| `accessKey`    | `LT_ACCESS_KEY`      | (required)                                       |
| `os`           | `EMBODY_BROWSER_OS`  | `ubuntu`; also `macos-tahoe`, `macos-sequoia`    |
| `idleTimeout`  |                      | service default 300 s (120 to 600)               |
| `queueTimeout` |                      | service default 600 s (300 to 900)               |
| `tunnel`       |                      | off; `tunnelName` picks one of several tunnels   |
| `endpoint`     | `EMBODY_BROWSER_URL` | `wss://embody-api.lambdatest.com/agent/browser`  |

The username and access key are your TestMu AI (LambdaTest) credentials, under Account Settings,
Password & Security. Sign up at [testmuai.com](https://www.testmuai.com/register/?redirectTo=https://embody.lambdatest.com/);
the free plan includes Embody credits.

## Session model

Embody has no create-session REST call. One CDP WebSocket connection is one browser: the service
allocates it when the client connects and deletes it when the connection closes. `create()` mints a
session ID and returns its connect URL, and the browser starts when `connectOverCDP` opens it.

- `browser.close()` ends the session and its billing. `destroy()` drops the local record; there
  is no remote call to make. A session with no traffic for `idleTimeout` also ends.
- `getById()`, `list()` and `getConnectUrl()` read sessions created in the same process for the
  same account and endpoint. Embody has no session lookup API.
- `list()` returns sessions that have not been `destroy()`ed, not live browsers: the adapter cannot
  see `browser.close()` or an idle timeout. Call `destroy()` after `browser.close()` to drop the
  record. Entries carry no connect URL; use `getConnectUrl(sessionId)`.
- Each connection to a connect URL starts a new billed browser, so open it once per session.
- When every warm browser is taken, the connection waits in a queue (up to `queueTimeout`).
  Pass a connect timeout of about 120 s.

## Session options

| ComputeSDK option | Embody                                                                 |
| ----------------- | ---------------------------------------------------------------------- |
| `viewport`        | `resolution` (`<width>x<height>`, default 1920x1080)                   |
| `proxies`         | `geoLocation` from the first `geolocation.country`; `true` and custom proxy servers are ignored with a warning |
| `timeout`         | Ignored with a warning: the maximum length comes from the account's plan |
| `keepAlive`       | Ignored with a warning: closing the connection ends the session        |
| `recording`       | Ignored with a warning: browser sessions are not recorded              |
| `logging`         | Ignored with a warning                                                 |
| `stealth`         | Ignored with a warning                                                 |
| `region`          | Ignored with a warning: use a proxy country for the location pages see |
| `profileId`, `extensionIds`, `saveDownloads`, `userMetadata` | Ignored with a warning |

A proxy country and the tunnel cannot be combined; with both, the tunnel is used.

## Security

The connect URL carries the username and access key as userinfo, which the WebSocket client sends
as `Authorization: Basic`. Treat the URL as a secret: do not log or persist it. Playwright can
include the endpoint in a connect error, so report only the status of a failed connection.

---

[Browser providers](https://www.computesdk.com/providers/browsers) · [Public benchmarks](https://www.computesdk.com/benchmarks)
