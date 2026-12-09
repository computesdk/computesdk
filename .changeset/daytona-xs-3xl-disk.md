---
"@computesdk/daytona": patch
"@computesdk/cloudflare": patch
"@computesdk/railway": patch
---

Stop refusing sizes over a plan or account limit; the SDK now refuses only what a provider can never run.

- Daytona: `xs` and `3xl` request a disk like the other sizes (5× RAM): `xs` 5 GiB (v2 and v0), `3xl` 320 GiB. v2 and v0 drop their assumed CPU/RAM caps (Daytona sets per-sandbox limits per organization), so v0 now supports `xl`–`3xl`, sent without a disk so Daytona uses its default.
- Cloudflare: `xl`–`3xl` are supported at 20 GB disk; the per-instance maximum is an account limit.
- Railway: `2xl` and `3xl` are supported; the size maximum is per plan, with Enterprise set per agreement.
