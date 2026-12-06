---
"computesdk": patch
"@computesdk/provider": patch
---

Add `filesystem.writeFileMany`, `filesystem.readFileMany` and `filesystem.deleteFileMany` for batching file operations. They run concurrently on top of the single-file methods, so every provider that already supports filesystem gets them; `readFileMany` keeps the caller's order, and batch writes/reads/removes reject with the first failure.
