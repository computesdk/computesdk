---
'@computesdk/microsandbox': patch
---

Align streamed `writeFile` chunks to 3 MiB to match Microsandbox's `FS_CHUNK_SIZE` / `DEFAULT_FILESYSTEM_BULK_RECORD_PAYLOAD` (33% fewer N-API crossings and wire records for large file writes).
