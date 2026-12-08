---
"@computesdk/lelantos": patch
---

Make `list()` return every sandbox. It read a single page from E2B's paginator, so a Lelantos account with more than one page only saw the first.
