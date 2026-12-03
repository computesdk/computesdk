---
'@computesdk/promigence': patch
---

Map standard sizes to all of Promigence's published tiers: xs→`xsmall`, md→`small`, lg→`medium`, xl→`large-16` (8 vCPU / 16 GiB, was `large` at 32 GiB), 2xl→`xlarge`, 3xl→`2xlarge`. `sm` is now `unsupported` (no 1 vCPU / 2 GiB tier) instead of `unknown`.

Without an `image`, every size but md now boots a per-account snapshot built at its tier (`csdk-node22-4cpu-16gb` for lg, and so on) instead of returning `requires-build`; `sizeSnapshots` overrides the names, and `scripts/provider-setup.mjs promigence` builds them.
