---
"@computesdk/daytona": patch
---

Add `daytonaV0` (provider name `daytona-v0`): sandboxes on Daytona's v0 platform through the v0 client bundled in `@daytona/sdk` 2.x, alongside `daytona` on v2. The same Daytona API key works for both, so a caller can fall back to v0 when v2 has no capacity.
