---
"@computesdk/vercel": patch
---

Capture Vercel Sandbox snapshots without stopping the source sandbox (`sandbox.snapshot({ stop: false })`), and update `snapshot.capabilities` to declare `destroysSource: false` and `source: 'kept'`.
