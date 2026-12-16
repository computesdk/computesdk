---
"@computesdk/sandbox0": patch
"@computesdk/superserve": patch
"@computesdk/tangle": patch
"@computesdk/tensorlake": patch
"@computesdk/uno": patch
"@computesdk/upstash": patch
---

Resolve the `unknown` lifetimes of sandbox0, superserve, tangle, tensorlake, uno and upstash: each now declares `lifetime: { unbounded: true }`, citing the vendor docs or SDK. uno clears the box's sleep ceiling and upstash turns on keep-alive when the requested timeout is longer than the vendor's idle or sleep window. upstash refuses an ephemeral timeout over 3 days instead of shortening it. Command timeouts now return exit code 124 instead of throwing (sandbox0) or killing commands that had no timeout (tangle, uno). `getInfo().timeout` no longer reports made-up defaults.
