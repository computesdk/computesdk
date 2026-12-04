---
"@computesdk/heaven": patch
---

Run up to 512 commands and file transfers at once for one Heaven account, where the provider held them to 16. Heaven raised its own limit from 16 to 512, so a burst of commands across many Computers no longer waits in the provider's queue.
