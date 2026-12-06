---
"@computesdk/e2b": patch
---

Make `list()` return every sandbox. It read a single page from E2B's paginator, so a team with more than one page of sandboxes saw only the first.
