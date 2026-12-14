---
"@computesdk/promigence": patch
---

Add `extendLifetime(ms)`: it sets a sandbox's total running time to what it has run plus `ms`, clamped to the account's session limit.
