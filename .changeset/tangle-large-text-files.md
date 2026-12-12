---
"@computesdk/tangle": patch
---

Use multipart uploads and up to four parallel ranges for text files that exceed the inline filesystem limits. Whole-text reads accept up to 256 MiB and fall back to one stream when the server supplies no validator.
