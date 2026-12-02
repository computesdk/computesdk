---
"@computesdk/arker": patch
---

A sandbox created with a `timeout` is deleted once that time has passed, as other providers end theirs, instead of being left paused. Snapshots no longer inherit the lifetime of the sandbox they were taken from. A sandbox created without a `timeout`, with `timeout: 0`, or with one longer than Arker's 30-day maximum lives until it is destroyed, as before.
