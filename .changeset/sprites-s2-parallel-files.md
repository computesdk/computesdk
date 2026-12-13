---
"@computesdk/sprites": patch
---

On S2, `readFile` and `writeFile` move files over 8 MiB in 8 MiB chunks, four at a time, roughly halving the time for large files.
