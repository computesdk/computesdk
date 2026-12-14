---
"@computesdk/e2b": patch
---

E2B instances declare their lifetime (300,000 ms default, 24-hour maximum per E2B's Pro plan) and support `extendLifetime(ms)` through `Sandbox.setTimeout`, capped at 24 hours.
