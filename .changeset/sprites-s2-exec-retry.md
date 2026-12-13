---
"@computesdk/sprites": patch
---

On S2, file operations retry when Sprites loses an exec stream (`exec_stream_lost`). Writes now put each 8 MiB chunk at its own offset, so a repeated chunk can't duplicate bytes.
