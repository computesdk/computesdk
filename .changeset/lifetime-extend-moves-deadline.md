---
"@computesdk/amber": patch
"@computesdk/archil": patch
"@computesdk/arker": patch
"@computesdk/aws": patch
"@computesdk/bead": patch
"@computesdk/beam": patch
"@computesdk/blaxel": patch
"@computesdk/boat": patch
"@computesdk/cli": patch
"@computesdk/codewire": patch
"@computesdk/collimate": patch
"computesdk": patch
"@computesdk/daytona": patch
"@computesdk/e2b": patch
"@computesdk/freestyle": patch
"@computesdk/getrollouts": patch
"@computesdk/gravixlayer": patch
"@computesdk/groundbox": patch
"@computesdk/hopx": patch
"@computesdk/instabox": patch
"@computesdk/isorun": patch
"@computesdk/kosa8": patch
"@computesdk/kubi": patch
"@computesdk/lelantos": patch
"@computesdk/lightning": patch
"@computesdk/lizard": patch
"@computesdk/lumicage": patch
"@computesdk/namespace": patch
"@computesdk/neevcloud": patch
"@computesdk/novita": patch
"@computesdk/pethost": patch
"@computesdk/platinum": patch
"@computesdk/promigence": patch
"@computesdk/provider": patch
"@computesdk/run-cloud": patch
"@computesdk/runtime": patch
"@computesdk/sandbox-cli": patch
"@computesdk/sandbox0": patch
"@computesdk/styne": patch
"@computesdk/tenki": patch
"@computesdk/tensorlake": patch
"@computesdk/vercel": patch
---

`extendLifetime(ms)` now moves an instance's deadline `ms` later on every adapter: a sandbox due at 3pm, extended by 1h, is due at 4pm. Before, some adapters set the deadline to now + ms (which could shorten it) and others only lengthened it to now + ms.

- New `instance.getExpiresAt()`: the current deadline, read fresh from the provider (`null` when there is none). Every adapter with `extendLifetime` has it, and the factory refuses one without it, so a caller can bring a deadline to a target by extending `target - getExpiresAt()`.
- Adapters read the current deadline fresh at extend time and never add a deadline to a sandbox that has none. beam, isorun, run-cloud and sandbox0 can't report or move their deadline by an amount, so they no longer offer `extendLifetime`.
- The platform provider adds to the sandbox's current timeout, so paused time no longer inflates an extension, and gains `pause()`/`resume()` and the `requirePause` create option.
- Adapters with plan-dependent limits take an optional `lifetimePlan` config; with it, `minLifetimeMs` is checked against that plan's limit instead of the lowest one. New core helpers `lifetimeForPlan` and `extendFromNowMs`.
- CLI: `sandboxes extend --for` adds to the timeout; `--timeout-ms` is validated (and accepts `2h`) and must cover `--min-lifetime`.
- Removed unused `extensionBasis`, the never-thrown `exceeds` error code and `lifetimeCeilingMs`.
