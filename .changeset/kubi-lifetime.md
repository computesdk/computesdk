---
"@computesdk/kubi": patch
---

`extendLifetime(ms)` now moves a screen's end time to `ms` from now, as the SDK contract says, instead of adding `ms` to the old end time. It never moves the end time earlier and stays within 30 days. `instances.lifetime` now declares the 30-day max.
