---
"@computesdk/briq": patch
---

chore(briq): update `@briq-cloud/sdk` to ^0.5.0. By default commands and files still go through the Briq API; the SDK's `BRIQ_SDK_ACCESS` variable (`lazy`, `background` or `inline`) now opts in to sending short commands to the sandbox's regional address. The SDK can retry an eligible create failure with the same idempotency key, three attempts in total at most.
