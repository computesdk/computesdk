---
'computesdk': patch
'@computesdk/provider': patch
---

Add `filesystem.readFileMany`, `writeFileMany`, and `deleteFileMany` to every instance. They run the single-file primitives with bounded concurrency, keep input order for reads, and share one implementation across native and shell-backed filesystems.
