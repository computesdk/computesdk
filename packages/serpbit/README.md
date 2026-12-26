# @computesdk/serpbit

Serpbit browser provider for ComputeSDK. Cloud Chrome for scraping and AI agents, driven over CDP:
see [serpbit.com/browser-api](https://serpbit.com/browser-api/).

```bash
npm install @computesdk/serpbit
```

```ts
import { serpbit, type SerpbitSessionOptions } from '@computesdk/serpbit';
import { chromium } from 'playwright-core';

const sb = serpbit({ apiKey: process.env.SERPBIT_API_KEY });

const options: SerpbitSessionOptions = { country: 'de' };
const session = await sb.session.create(options);
const browser = await chromium.connectOverCDP(session.connectUrl!);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');

await browser.close();
await sb.session.destroy(session.sessionId);
```

## Config

| option    | env                | default                   |
| --------- | ------------------ | ------------------------- |
| `apiKey`  | `SERPBIT_API_KEY`  | none (required)           |
| `baseUrl` | `SERPBIT_BASE_URL` | `https://api.serpbit.com` |

Create an API key in the Serpbit dashboard: [app.serpbit.com](https://app.serpbit.com).

## Session options

| ComputeSDK option | Serpbit                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `timeout`         | `ttl_s` (seconds; capped by your plan)                                                    |
| `proxies`         | Every session goes out through a residential exit; `geolocation.country` picks the country |
| `profileId`       | `profile`, saved back when the session ends                                               |
| `stealth`         | Always on; `stealth: false` is ignored with a warning                                     |
| `headless`        | Always a full browser on a virtual display; `headless: true` is ignored with a warning    |
| `keepAlive`       | A session lives until `destroy`, its timeout, or 10 minutes without a client              |
| `viewport`        | Each session draws a real device screen; ignored with a warning                           |
| `recording`, `logging`, `region`, `extensionIds`, `userMetadata`, `saveDownloads` | Not supported; ignored with a warning |

Serpbit's own options, on the same `create` call (type them as `SerpbitSessionOptions`):

| option          | meaning                                                                       |
| --------------- | ----------------------------------------------------------------------------- |
| `country`       | Exit country, two letters (default `us`)                                      |
| `platform`      | `linux` (default), `windows` or `macos`: the device the browser presents      |
| `site`          | The site the session is for; Serpbit picks the platform measured to pass it   |
| `block`         | Resource types not to load, e.g. `['image', 'media']`, to save traffic        |
| `solveCaptchas` | Solve Turnstile and reCAPTCHA v2 widgets that stay unsolved (default `true`)  |
| `persistProfile`| With `profileId`: `false` starts from the profile without saving it back      |

`create` returns an authenticated CDP websocket URL (`connectUrl`), and looking up an active session
by ID returns it again. Every browser starts with a default context and an open page. The session
answer also has `live_url`: the browser's screen in a web page, where a person can take control
for a login or a CAPTCHA.

Profiles (`sb.profile.create/get/list/delete`) keep cookies, storage and logins between sessions.
`metadata.platform` and `metadata.country` on `create` fix the device and the country the profile
presents. One profile can be open in one session at a time.

## Billing and limits

- Sessions are billed by the residential traffic they move (at least 1 MB a session), not by
  browser time. CAPTCHA solves are billed per solve.
- Your plan sets how many sessions can be open at once; a session over the limit is refused with
  HTTP 429.

---

[Browser providers](https://www.computesdk.com/providers/browsers) · [Public benchmarks](https://www.computesdk.com/benchmarks)
