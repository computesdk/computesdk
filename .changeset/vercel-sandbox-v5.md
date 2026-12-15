---
"@computesdk/vercel": patch
---

Upgrade `@vercel/sandbox` to `^5.3.1`, add `architecture` (`amd64` / `arm64`) support on provider config and create options (scoping `arm64` region placement to `iad1`), and translate generic `runtime` options to Vercel managed images since v5 removed `runtime`.
