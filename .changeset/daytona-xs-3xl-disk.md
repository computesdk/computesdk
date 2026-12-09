---
"@computesdk/daytona": patch
---

Daytona `xs` now requests 5 GiB of disk (5× RAM, like the other sizes) instead of Daytona's 3 GiB default, on v2 and v0. `3xl` is now unsupported on v2: Daytona caps a sandbox at 32 GiB RAM and rejected every 64 GiB create.
