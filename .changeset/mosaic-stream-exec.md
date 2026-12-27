---
'@computesdk/mosaic': patch
---

Use single-request streaming `POST /v1/sandboxes/{id}/exec` (`stream: true`) for long commands, falling back to `/processes` when unsupported or interrupted.
