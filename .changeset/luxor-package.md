---
"@computesdk/luxor": patch
"@computesdk/tenki": patch
"@computesdk/workbench": patch
---

Rename `@computesdk/tenki` to `@computesdk/luxor`, with provider id `luxor`. The old package is deprecated but keeps working: it re-exports the new one with its existing exports and `tenki` provider id. The workbench accepts `luxor` as well as `tenki`.
