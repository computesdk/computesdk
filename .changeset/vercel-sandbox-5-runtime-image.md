---
"@computesdk/vercel": patch
---

Adapt to `@vercel/sandbox` 5, which removed the `runtime` create option: map the `runtime` shorthand to a Vercel Managed Image (`image` still wins), never send `runtime` on the wire, and report the fixed 64 GiB disk for every sandbox.
