---
'@computesdk/daytona': patch
---

Fix Daytona disk sizes: `daytonaV0` `lg` requests 20 GiB (v0 rejects more than 20 GB per sandbox), and `daytona` `xl`/`2xl` now request 80/160 GiB so they pass a minimum-disk routing rule.
