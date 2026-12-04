---
"daemond": patch
---

Gzip the launcher runtime embedded in `daemonSeedScriptCommand` and inflate it with `node:zlib` on the box, so the base64 seed command fits under Modal's 64 KiB exec cap and E2B's 128 KiB single-argument cap.
