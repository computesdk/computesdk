# @computesdk/browserwasp

browserWasp browser provider for ComputeSDK. In-country cloud browsers for AI agents, driven over
CDP: see [browserwasp.com](https://browserwasp.com).

```bash
npm install @computesdk/browserwasp
```

```ts
import { browserwasp } from '@computesdk/browserwasp';
import { chromium } from 'playwright-core';

const bw = browserwasp({ apiKey: process.env.BROWSERWASP_API_KEY });

const session = await bw.session.create({ region: 'us-east-1' });
const browser = await chromium.connectOverCDP(session.connectUrl!);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');

await browser.close();
await bw.session.destroy(session.sessionId);
```

## Config

| option    | env                    | default                                  |
| --------- | ---------------------- | ---------------------------------------- |
| `apiKey`  | `BROWSERWASP_API_KEY`  | — (required)                             |
| `baseUrl` | `BROWSERWASP_BASE_URL` | `https://api.browserwasp.aqumenlab.com`  |

Create an API key in the browserWasp dashboard under API keys.

## Session options

| ComputeSDK option | browserWasp                                                                        |
| ----------------- | ---------------------------------------------------------------------------------- |
| `viewport`        | `browserSettings.viewport`                                                          |
| `timeout`         | `timeout` (seconds, 60 to 21600)                                                    |
| `keepAlive`       | `keepAlive`                                                                         |
| `recording`       | `browserSettings.recordSession`                                                     |
| `logging`         | `browserSettings.logSession`                                                        |
| `region`          | `region`: `us-east-1` (N. Virginia); more regions on request                       |
| `proxies`         | `true`, residential (with `geolocation`), or `custom` (your own proxy server)       |
| `profileId`       | `browserSettings.context`, saved back when the session ends                         |
| `userMetadata`    | `userMetadata`                                                                      |
| `stealth`         | Always on; `stealth: false` is ignored with a warning                               |
| `headless`        | Always a full browser on a virtual display; `headless: true` is ignored with a warning |
| `extensionIds`    | Not supported yet; ignored with a warning                                           |
| `saveDownloads`   | Not supported yet; ignored with a warning                                           |

`create` returns an authenticated CDP URL (`connectUrl`), and looking a running session up by ID
returns it again, so a worker that only has the session ID can connect. Every browser starts with
a default context and an open page.

## Session downloads

A file a page downloads is saved in the remote browser, so Playwright's `download.path()` has no
file on your machine. browserWasp keeps every download (whatever folder a CDP client asked Chrome
to use) and serves it back while the session runs and for an hour after it ends:

```ts
import { fetchSessionDownloads } from '@computesdk/browserwasp';

const download = page.waitForEvent('download');
await page.click('a[href$="some-file.txt"]');
await download;
const files = await fetchSessionDownloads({ apiKey }, session.sessionId);
// [{ name: 'some-file.txt', bytes: <Buffer ...> }]
```

`listSessionDownloads` lists names, sizes and times; `readSessionDownload` reads one file. A file
still downloading isn't listed yet, so poll until it appears.

## Performance

- **Ready browsers.** Each node keeps browsers started at the default 1920×1080 window, so a
  session that leaves `viewport` out (or asks for 1920×1080) starts in tens of milliseconds. Other
  window sizes start a fresh browser, which takes about a second.
- **Recording is on by default.** Session replays cost a little time on each page. Pass
  `recording: false` when you don't need the replay.
- **Concurrency** is set by your plan; a session over the limit is refused with HTTP 429.

---

[Browser providers](https://www.computesdk.com/providers/browsers) · [Public benchmarks](https://www.computesdk.com/benchmarks)
