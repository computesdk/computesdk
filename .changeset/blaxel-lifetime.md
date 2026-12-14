---
"@computesdk/blaxel": patch
---

Declare that Blaxel sandboxes without a timeout never expire and support `extendLifetime`, which moves the ttl (counted from creation) or `expires` date to the given time from now. `getInfo().timeout` now reports `0` for a sandbox with no ttl instead of 5 minutes.
