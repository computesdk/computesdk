---
"@computesdk/tenki": patch
---

Luxor (Tenki) instances declare their 30-minute default lifetime and support `extendLifetime(ms)` through `session.extend`, adding only the time needed to reach now + ms in steps of at most 24 hours.
