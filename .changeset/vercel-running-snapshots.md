---
"@computesdk/vercel": patch
---

Create running snapshots with `sandbox.snapshot({ stop: false })` and declare `destroysSource: false` and `source: 'kept'` in `snapshot.capabilities`.
