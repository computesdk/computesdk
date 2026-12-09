---
"@computesdk/boxlite": patch
---

Keep `writeFile` chunks under Linux's 128 KiB `MAX_ARG_STRLEN` limit and write to a sibling temp file before atomically renaming over the destination (removing the temp file on failure so failed uploads never erase existing files). Overwrites now preserve the destination's permission bits, resolve and atomically update symlink targets without replacing the link, and reject directory paths with an "Is a directory" error.
