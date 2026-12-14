---
"@computesdk/hopx": patch
---

Add `extendLifetime`, which resets a sandbox's auto-kill timeout to the given time from now. The provider now declares that sandboxes run until destroyed unless created with a `timeout`.
