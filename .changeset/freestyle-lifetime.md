---
"@computesdk/freestyle": patch
---

Support `extendLifetime` on Freestyle VMs that have a `ttlSeconds` deadline, setting it (counted from creation) to the VM's age plus the time asked for. VMs without a deadline are left as they are.
