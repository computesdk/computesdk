---
"@computesdk/agent37": patch
"@computesdk/boat": patch
"@computesdk/codesandbox": patch
"@computesdk/daytona": patch
"@computesdk/promigence": patch
"@computesdk/tenki": patch
"@computesdk/uno": patch
---

Report each provider's published disk in `sizing.resolved.diskMiB`: CodeSandbox 20 GB per VM, Promigence's per-tier disk, Boat's per-type disk, Agent37's default disk per shape, Daytona's 3 GiB default where no disk is requested, Luxor's 5 GiB default root disk, and Uno's configured default disk for xs, 2xl and 3xl.
