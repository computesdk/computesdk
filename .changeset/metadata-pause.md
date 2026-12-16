---
"@computesdk/archil": patch
"@computesdk/arker": patch
"@computesdk/blaxel": patch
"@computesdk/boat": patch
"@computesdk/boxlite": patch
"@computesdk/buddy": patch
"@computesdk/codesandbox": patch
"@computesdk/codewire": patch
"@computesdk/createos-sandbox": patch
"@computesdk/daytona": patch
"@computesdk/e2b": patch
"@computesdk/freestyle": patch
"@computesdk/gravixlayer": patch
"@computesdk/groundbox": patch
"@computesdk/heaven": patch
"@computesdk/isorun": patch
"@computesdk/kubi": patch
"@computesdk/lithosbox": patch
"@computesdk/miosa": patch
"@computesdk/mosaic": patch
"@computesdk/novita": patch
"@computesdk/orble": patch
"@computesdk/pethost": patch
"@computesdk/promigence": patch
"@computesdk/run-cloud": patch
"@computesdk/sail": patch
"@computesdk/sprites": patch
"@computesdk/styne": patch
"@computesdk/superserve": patch
"@computesdk/tenki": patch
"@computesdk/tensorlake": patch
"@computesdk/uno": patch
"@computesdk/upstash": patch
"@computesdk/vercel": patch
---

Declare `sandbox.pause` in each provider's `./metadata` entry point, matching the full adapter. Callers that read pause capabilities from metadata (to route pause-bound creates without loading provider SDKs) now see the same `{ memory, createOptions? }` as `provider.sandbox.pause`; each adapter's `pauseCapabilities` comes from the shared metadata constant, and the metadata parity tests compare pause too.
