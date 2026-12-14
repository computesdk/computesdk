---
"@computesdk/cli": patch
---

Add `compute byok concurrency set|clear` to set the most sandboxes an org runs on its own provider key at once, and show the limit and live count in `compute byok show`. A full key routes creates to the next provider instead of failing.
