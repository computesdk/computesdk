---
"@computesdk/briq": patch
---

chore(briq): update `@briq-cloud/sdk` to ^0.5.0. By default commands and files still go through the Briq API; the SDK's `BRIQ_SDK_ACCESS` variable (`lazy`, `background` or `inline`) now opts in to sending short commands to the sandbox's regional address. A create that gets no answer, a 503, or a gateway 502 or 504 is tried again with the same idempotency key, three attempts at most.
