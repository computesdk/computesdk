---
"@computesdk/codewire": patch
---

Upgrade `@codewire/sdk` to `^0.2.3`, route all filesystem operations through native `FileService` RPCs (`UploadFilePart`, `Remove`, `Mkdir`), use pooled SDK clients for organization and snapshot operations with 100ms snapshot readiness polling, and lower default exec timeout to 60s for unary `Exec`.
