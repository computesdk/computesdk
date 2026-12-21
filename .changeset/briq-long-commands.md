---
"@computesdk/briq": patch
---

fix(briq): run commands longer than 32 KiB (read from stdin) instead of refusing them with `invalid_argument`
