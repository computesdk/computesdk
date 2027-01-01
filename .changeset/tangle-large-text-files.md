---
"@computesdk/tangle": patch
---

`filesystem.writeFile` and `filesystem.readFile` handle text files above the inline request limits. Reads accept up to 256 MiB of UTF-8.
