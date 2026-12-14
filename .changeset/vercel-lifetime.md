---
"@computesdk/vercel": patch
---

Vercel instances declare their lifetime (300,000 ms default, 24-hour maximum per the @vercel/sandbox README) and support `extendLifetime(ms)` through `extendTimeout`, adding only the time needed to reach now + ms.
