# @computesdk/platinum-browser

Platinum browser provider for ComputeSDK. Cloud Chromium via [Platinum Browsers](https://www.platinum.dev/docs/browsers),
each browser in its own sandbox, driven over a CDP URL.

```bash
npm install @computesdk/platinum-browser
```

```ts
import { platinumBrowser } from '@computesdk/platinum-browser';
import { chromium } from 'playwright-core';

const pt = platinumBrowser({ apiKey: process.env.PLATINUM_API_KEY });

const session = await pt.session.create({ timeout: 300 });
const browser = await chromium.connectOverCDP(session.connectUrl!);
const page = browser.contexts()[0].pages()[0];
await page.goto('https://example.com');

await browser.close(); // disconnects only: the browser runs until destroy() or its timeout
await session.destroy();
```

## Config

| option | env | default |
|---|---|---|
| `apiKey` | `PLATINUM_API_KEY` | (required) |
| `apiUrl` | `PLATINUM_API_URL` | `https://api.platinum.dev` |

Create a key in the [Platinum dashboard](https://www.platinum.dev/dashboard#apikeys). A scoped key needs `browsers:write`
(minting CDP URLs and reading downloads need it). `apiUrl` must be https (plain http only for localhost). No other
environment variable changes what the provider does.

## Sessions

`create()` returns the browser's `cdp_url` as `connectUrl` in one request. Reads carry no CDP URL, so `getById()` and
`getConnectUrl()` mint a fresh one (it lasts an hour); `list()` leaves `connectUrl` out.

| ComputeSDK option | `POST /v1/browsers` field |
|---|---|
| `timeout` (seconds) | `max_duration_minutes` (rounded up, at most 10080) with `on_expire: "delete"`. Without a `timeout` the browser is deleted after 60 minutes, so a crashed caller never leaves one running. |
| `viewport` | `viewport` (500 to 1920 wide, 300 to 1080 high) |
| `region` | `region`, only for a Platinum region (`eu-west`, `us-east`); any other name warns once and Platinum places the browser |
| `profileId` | `profile_id` with `persist: true`: destroy() and the timeout save the browser back into the profile. The browser holds the profile until it is deleted. |
| `extensionIds` | `extensions` (up to 5) |
| `userMetadata` | `metadata` |
| `recording: true` | `record: true` (an MP4 of the agent's tab) |
| `proxies: true` | `proxy: { type: "managed", country: "US" }`, the managed residential proxy |
| `proxies: [{ type: "residential" \| "isp", geolocation }]` | `proxy: { type: "managed", country, state, city }` (country defaults to US) |
| `proxies: [{ type: "custom", server, username, password }]` | `proxy: { server, username, password, country }` |
| `proxies: [{ type: "datacenter" }]` | no proxy: a browser without one leaves from its datacenter address (warns once) |
| `stealth: true` | `captcha: { solve: "auto" }`, plus `mode: "auto"` when `proxies` is left out and there is no `profileId` |
| `keepAlive: true`, `saveDownloads` | nothing to send: a browser outlives its client and keeps every download |
| `keepAlive: false`, `logging: false` | not available; warns once |

**Stealth.** Every Platinum browser presents a consistent desktop Chrome fingerprint. `stealth: true` adds automatic
CAPTCHA solving (billed per solve that works) and, when you named no proxy, auto mode: the browser starts on its
datacenter address and moves to a residential exit when a site blocks it. Both are granted per organization; until your
organization has one, `create()` leaves it out, warns once, and creates the browser without it. See
[Solve CAPTCHAs](https://www.platinum.dev/docs/browsers-captcha) and [Auto mode](https://www.platinum.dev/docs/browsers-auto).

Statuses: `running` and `unresponsive` (Chromium restarting) map to `running`; `starting`, `pausing`, `paused` and
`resuming` to `created` (a paused browser wakes when you connect); `failed` to `failed`; `deleted` to `completed`, or
`timed_out` when its `timeout` deleted it.

Requests the API refused before doing anything (429, 503 with `Retry-After`) are retried up to 3 times. A create is sent
again only when the API says nothing was made. `connectUrl` carries a credential for the browser; don't log it.

## Profiles, extensions, logs, recordings

- `profile`: create (a name is required by Platinum, so an unnamed profile gets `computesdk-<uuid>`), get, list, delete,
  on `/v1/browsers/profiles`. A profile holds cookies and `localStorage`.
- `extension`: upload a Manifest V3 CRX or zip, get, delete, on `/v1/browsers/extensions`.
- `logs`: the browser's lifecycle events (`browser.created`, `browser.ready`, `browser.paused`, `browser.failed`, ...)
  from the last 7 days. Platinum keeps no page console log.
- `recording`: the newest recording of a browser created with `recording: true`, with an MP4 URL valid for 6 hours.

## Downloads

Platinum keeps every file a page downloads, whatever drives the browser. Read them while the browser runs:

```ts
import { fetchSessionDownloads, listSessionDownloads, readSessionDownload } from '@computesdk/platinum-browser';

const files = await fetchSessionDownloads({ apiKey }, session.sessionId);
// [{ name: 'invoice-12.pdf', bytes: <Buffer ...> }]
```
