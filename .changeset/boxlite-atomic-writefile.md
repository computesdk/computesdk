---
"@computesdk/boxlite": patch
---

Keep `writeFile` chunks under Linux's 128 KiB `MAX_ARG_STRLEN` limit and write to a sibling temp file before atomically renaming over the destination (removing the temp file on failure so failed uploads never erase existing files).
