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

| ComputeSDK option | `POST /v1/browsers` field |
|---|---|
| `timeout` (seconds) | `max_duration_minutes` (rounded up; sent as is past Platinum's 10080, which the API rejects) with `on_expire: "delete"` |
| no `timeout` | 15 minutes, then the browser is deleted, so a caller that crashed never leaves one running for long |
| `viewport` | `viewport` (500 to 1920 wide, 300 to 1080 high) |
| `region` | `region`, as given. Another vendor's name ending in a number, such as `us-east-1`, is dropped with one warning. No `region` is sent unless you name one. |
| `profileId` | `profile_id` with `persist: true`: destroy() and the timeout save the browser back into the profile. The browser holds the profile until it is deleted. |
| `extensionIds` | `extensions` (up to 5) |
| `userMetadata` | `metadata` |
| `recording: true` | `record: true` (an MP4 of the agent's tab) |
| `proxies: true` | `proxy: { type: "managed", country: "US" }`, the managed residential proxy |
| `proxies: [{ type: "residential" \| "isp", geolocation }]` | `proxy: { type: "managed", country, state, city }`. Without geolocation the country is US. A state in ISO 3166-2 form (`US-CA`) names its own country; a bare state or a city without a country throws. |
| `proxies: [{ type: "custom", server, username, password }]` | `proxy: { server, username, password, country }` |
| `proxies: [{ type: "datacenter" }]` | no proxy: a browser without one leaves from its datacenter address (warns once) |
| `stealth: true` | `captcha: { solve: "auto" }` |
| `keepAlive: true`, `saveDownloads` | nothing to send: a browser outlives its client and keeps every download |
| `keepAlive: false`, `logging: false` | not available; warns once |

No proxy is added unless you pass `proxies`. Any other key is sent to Platinum as given: see
[Platinum-specific options](#platinum-specific-options).

`create()` returns the browser's `cdp_url` as `connectUrl` in one request. That URL lasts one hour, whatever the
`timeout`; a connection already open stays open after it expires. Reads carry no CDP URL, so `getById()` and
`getConnectUrl()` mint a fresh one that lasts as long as the browser has left to run, at most 24 hours. `list()` leaves
`connectUrl` out.

Statuses: `running` maps to `running`, and so do `paused` and `resuming`, since a client that connects wakes the browser.
`starting`, `pausing` and `unresponsive` (Chromium restarting, back within about a minute) map to `created`; `failed` to
`failed`; `deleted` to `completed`, or `timed_out` when its `timeout` deleted it. `getInstance().status` keeps Platinum's
own status. `getById()` answers `created` with an empty `connectUrl` while the browser cannot take a URL.

**Stealth.** Every Platinum browser presents one consistent desktop Chrome fingerprint. `stealth: true` adds
[automatic CAPTCHA solving](https://www.platinum.dev/docs/browsers-captcha) and nothing else: no proxy, no residential
exit. CAPTCHA solving is granted per organization. A create refused it (`403 captcha_solving_not_enabled`, or
`503 captcha_solving_unavailable` on an installation without a solver) is not retried: `create()` leaves `captcha` out
at once, warns once, creates the browser without it, and asks again 10 minutes later.

## Platinum-specific options

Any key that is not a ComputeSDK option is a [Platinum create field](https://www.platinum.dev/docs/browsers#create-a-browser)
and goes into `POST /v1/browsers` as given, after the mapped ones, so it wins over them. A field Platinum adds later
works the same way, with no new release of this package. Type the options as `PlatinumSessionOptions`:

```ts
import { platinumBrowser, type PlatinumSessionOptions } from '@computesdk/platinum-browser';

const pt = platinumBrowser({ apiKey: process.env.PLATINUM_API_KEY });

// A real Chromium window, a Windows desktop, no ad or analytics requests.
// https://www.platinum.dev/docs/browsers#choose-headless-or-headful
// https://www.platinum.dev/docs/browsers-identity#set-the-fingerprint
const windowed: PlatinumSessionOptions = { headful: true, fingerprint: { platform: 'windows' }, block_ads: true };
await pt.session.create(windowed);

// CAPTCHA solving with your own caps, instead of the defaults `stealth: true` asks for.
// https://www.platinum.dev/docs/browsers-captcha
const capped: PlatinumSessionOptions = { captcha: { solve: 'auto', max_solves: 20, max_spend_usd: 0.05 } };
await pt.session.create(capped);

// Open a sign-in page before create() returns, and pause after 10 idle minutes.
// https://www.platinum.dev/docs/browsers#open-a-page-at-create, https://www.platinum.dev/docs/browsers-manage#set-an-idle-timeout
const signIn: PlatinumSessionOptions = { start_url: 'https://example.com/login', idle_timeout_minutes: 10 };
await pt.session.create(signIn);
```

- Platinum refuses a field it does not know with `400 bad_request`, naming it.
- `headless` is not a Platinum field: `headless: false` is sent as `headful: true`, and `headless: true` sends nothing.
- A field your organization is not granted (`captcha`, or `mode: "auto"`) is handled as under Stealth: left out with one
  warning, and asked for again 10 minutes later.
- A key set to `undefined` is not sent.

## Costs

- **CAPTCHA solving** (`stealth: true`) is billed per solve that works; a failed solve costs nothing. Each browser is
  capped at 100 solves and $0.50 by default. See [What it costs](https://www.platinum.dev/docs/browsers-captcha#what-it-costs)
  and [Limits](https://www.platinum.dev/docs/browsers-captcha#limits).
- **Terms of service.** Use CAPTCHA solving only where the site allows automated access. Many sites' terms forbid
  solving their CAPTCHAs, and you are responsible for using it where it is allowed.
- **The managed residential proxy** (`proxies`, or a native `mode: "auto"` once it moves to a residential exit) is
  billed per GiB on top of the browser, and needs an organization that has bought credits. See [Use the managed residential proxy](https://www.platinum.dev/docs/browsers-identity#use-the-managed-residential-proxy).
- A browser is billed as a sandbox of its size while it runs. See [Billing](https://www.platinum.dev/docs/billing).

## Regional routing

With the hosted API (`apiUrl` left at `https://api.platinum.dev`), calls go where Platinum's own SDK sends them.
api.platinum.dev forwards calls about a us-east browser to us-east; `https://us-east.api.platinum.dev` serves them
without that hop.

- A call about one browser (get, delete, CDP URL, downloads, recordings, events) goes to the host of the region the
  browser's row names, learned from the create, get or list that returned it.
- A create that names a region goes to that region's host.
- A create that names none goes to api.platinum.dev. The region it lands in is remembered per API key for 10 minutes
  (1 minute for a token that is not a `pt_live_` key). Later region-less creates go straight to that region's host,
  naming that region. It is the region api.platinum.dev already picked for them, so where a browser lands does not
  change; the create only skips a hop, as Platinum's SDK does. After that window, one create goes to api.platinum.dev
  again.
- A regional host that cannot be reached is skipped for 5 minutes. The call goes to api.platinum.dev once, when that is
  safe. A browser the regional host does not know is asked of api.platinum.dev. A learned create the region refused
  before making anything is sent to api.platinum.dev as you wrote it.
- Profiles, extensions and lists always go to api.platinum.dev. What is remembered is bounded: 10,000 browsers and
  1,000 keys, oldest dropped first.

With any other `apiUrl`, every call goes to it, so a key for another deployment never reaches production.

## Retries

The API's own `Should-Retry` header or `retryable` field decides when it gives one. Otherwise:

- GET and DELETE are retried on 429, 502, 503, 504 and network errors.
- A browser create's first attempt carries no `Idempotency-Key`, so a create its caller abandons is deleted by the API
  when the connection drops, and bills nothing. It is sent again only when nothing was made: a connection that never
  opened, 429, or a 503 the API answers before making anything. Those retries carry one key: a retry whose answer is
  lost, or that gets 502, 503, 504 or `409 in_progress`, is sent again with it and returns the browser it made. A create
  that fails after its retries carries the key as `idempotencyKey`.
- Other POSTs are retried on 429 and 503, and on a connection that never opened. A profile or extension create's 503 is
  retried only when the API answered before making anything.
- A create refused CAPTCHA solving is never retried (see Stealth).

There are up to 3 retries per call, waiting `Retry-After` when given, at most 30 seconds in all. `connectUrl` carries a
credential for the browser; don't log it.

## Profiles, extensions, logs, recordings

- `profile`: create, get, list and delete, on `/v1/browsers/profiles`. A name is required by Platinum, so an unnamed
  profile gets `computesdk-<uuid>`. A profile holds cookies and `localStorage`. Your tags are at `metadata`, and the
  API's own fields at `platinum`.
- `extension`: upload a Manifest V3 CRX or zip, get, delete, on `/v1/browsers/extensions`. An extension that asks for a
  dangerous permission (`debugger`, `nativeMessaging`, `proxy`, `privacy`) is refused with `400
  extension_permission_refused` unless you allow it:
  `const options: PlatinumExtensionOptions = { file, allowPermissions: ['debugger'] }`.
- `logs`: the browser's lifecycle events (`browser.created`, `browser.ready`, `browser.paused`, `browser.failed`, ...)
  from the last 7 days. Platinum keeps no page console log.
- `recording`: the newest recording with video of a browser created with `recording: true`, with an MP4 URL valid for
  6 hours.

## Downloads

Platinum keeps every file a page downloads, whatever drives the browser. Read them while the browser runs:

```ts
import { fetchSessionDownloads, listSessionDownloads, readSessionDownload } from '@computesdk/platinum-browser';

const files = await fetchSessionDownloads({ apiKey }, session.sessionId);
// [{ name: 'invoice-12.pdf', bytes: <Buffer ...> }]
```
