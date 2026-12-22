---
"@computesdk/briq": patch
---

chore(briq): update `@briq-cloud/sdk` to ^0.5.0. Commands and files keep going through the Briq API (the SDK's default). A create that gets no answer, or a 502, 503 or 504, is retried with the same idempotency key.
