---
"@computesdk/pethost": patch
---

Add `extendLifetime(ms)`: it sets a sandbox's `deleteAfterSeconds` to its age plus `ms`, and leaves a sandbox without a lifetime alone.
