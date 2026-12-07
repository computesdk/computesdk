---
"@computesdk/gravixlayer": patch
---

gravixlayer: floor the SDK at ^0.1.62 — caret semantics matching the workspace provider convention (e2b, daytona, vercel, runloop all declare caret floors), so consumers float patch releases instead of waiting on adapter republishes. 0.1.62 is the current latest line.
