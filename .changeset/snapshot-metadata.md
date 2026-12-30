---
"@computesdk/archil": patch
"@computesdk/beam": patch
"@computesdk/blaxel": patch
"@computesdk/boat": patch
"@computesdk/daytona": patch
"@computesdk/isorun": patch
"@computesdk/microsandbox": patch
"@computesdk/modal": patch
"@computesdk/namespace": patch
"@computesdk/promigence": patch
"@computesdk/railway": patch
"@computesdk/run-cloud": patch
"@computesdk/runloop": patch
"@computesdk/sail": patch
"@computesdk/superserve": patch
"@computesdk/tangle": patch
"@computesdk/tensorlake": patch
"@computesdk/tuist": patch
"@computesdk/uno": patch
"@computesdk/upstash": patch
"@computesdk/vercel": patch
---

Declare snapshot capabilities in each adapter's `./metadata` entry (`snapshot.capabilities`, the same object `provider.snapshot.capabilities` returns), so routers can tell which providers snapshot and restore without loading a vendor SDK. Declared capabilities now state both halves: `snapshot.create` captures a running instance and `create({ snapshotId })` boots a new one from it. Boat, Lightning, OpenComputer and Runloop declare the snapshots they already took and restored; Heaven declares none for the Sandboxes API (`hprj_` keys), which has no snapshot manager.
