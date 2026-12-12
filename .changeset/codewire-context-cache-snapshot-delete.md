---
"@computesdk/codewire": patch
---

Cache organization discovery and Codewire client instances across repeated `codewire()` calls with matching credentials, and add bounded retry on `409 SNAPSHOT_IN_USE` in `snapshot.delete()`.
