---
"@computesdk/daytona": patch
---

Accept an `entrypoint` create option that replaces a registry image's entrypoint on an image boot (e.g. `['sleep', 'infinity']`), so an image whose own entrypoint remounts `/tmp` (such as `docker:*-dind`) does not hide the Daytona v2 daemon's process logs and fail commands with `CURSOR_EXPIRED`.
