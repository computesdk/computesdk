---
"@computesdk/agentuity": patch
"@computesdk/bead": patch
"@computesdk/briq": patch
"@computesdk/buddy": patch
"@computesdk/gcp": patch
"@computesdk/cloudflare": patch
---

Declare verified lifetimes instead of `unknown`, so minimum-lifetime requests can route to these providers.

- agentuity: `unbounded` (idle timeout only); `create({ timeout })` sets the idle timeout to the requested lifetime. Adds native `pause`/`resume` (filesystem only). Commands without a timeout are no longer cut off at 2 minutes, and a timed-out execution returns exit code 124.
- bead: `maxMs` is the int32-seconds limit of bead's create `timeout` (no published cap); a configured `timeout` is clamped to it.
- briq: `unbounded` (no TTL is set; idle sleep resumes on use). `create` accepts `timeout`. Adds `pause`/`resume` via Briq stop/start (disk kept). A command timeout returns 124 instead of throwing; commands without a timeout get Briq's one-hour exec maximum instead of 30 s; longer timeouts run as a shell job.
- buddy: `unbounded` (Buddy's `timeout` is an inactivity stop). New `idleTimeout` config (`timeout` is deprecated); a requested lifetime raises the idle window, never lowers it. `getInfo().timeout` is 0.
- gcp (cloud-run): `unbounded`. Create no longer uses `timeout` as the CLI start deadline; the gateway keeps a sandbox from the idle reaper until its requested lifetime ends (`lifetime` gateway feature). Commands without a timeout are no longer killed at 5 minutes.
- cloudflare: `unbounded` (inactivity stop only). Commands without a timeout get the 15-minute exec maximum (or `config.timeout`) instead of 30 s; longer timeouts run as a shell job; command timeouts return 124 in both modes.
