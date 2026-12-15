---
"computesdk": patch
"@computesdk/aws": patch
"@computesdk/bead": patch
"@computesdk/beam": patch
"@computesdk/blaxel": patch
"@computesdk/cloudflare": patch
"@computesdk/codesandbox": patch
"@computesdk/digitalocean": patch
"@computesdk/e2b": patch
"@computesdk/freestyle": patch
"@computesdk/gcp": patch
"@computesdk/hopx": patch
"@computesdk/leap0": patch
"@computesdk/lightning": patch
"@computesdk/lumicage": patch
"@computesdk/maritime": patch
"@computesdk/miosa": patch
"@computesdk/modal": patch
"@computesdk/namespace": patch
"@computesdk/railway": patch
"@computesdk/sprites": patch
"@computesdk/superserve": patch
"@computesdk/tensorlake": patch
"@computesdk/upstash": patch
"@computesdk/vercel": patch
---

`runCommand` now throws when the provider API call itself fails (network error, rate limit, auth, sandbox not running), instead of returning a fake `exitCode: 127` result with the error in `stderr`. This matches the documented contract (docs/sdk/errors.md): a command that runs and exits nonzero is still returned in `exitCode`; an API failure throws. The thrown error keeps the SDK's original error on `cause`, so its status, code and retry hints survive. Command timeouts still return `124`, and Modal now reports its SDK timeout on a timed command as `124` too. The shared `streamCommandViaProcess` helper (used by E2B, Bead, Lumicage and others) also throws when the process can't be started, instead of returning `START_FAILURE_EXIT_CODE` (127, now deprecated), and Namespace throws when its command stream ends without an exit status.
