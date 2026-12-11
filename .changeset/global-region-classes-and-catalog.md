---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/archil": patch
"@computesdk/blaxel": patch
"@computesdk/buddy": patch
"@computesdk/codewire": patch
"@computesdk/daytona": patch
"@computesdk/e2b": patch
"@computesdk/givemeanode": patch
"@computesdk/heaven": patch
"@computesdk/isorun": patch
"@computesdk/kubi": patch
"@computesdk/modal": patch
"@computesdk/novita": patch
"@computesdk/pethost": patch
"@computesdk/promigence": patch
"@computesdk/railway": patch
"@computesdk/superserve": patch
"@computesdk/uno": patch
"@computesdk/vercel": patch
---

Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
