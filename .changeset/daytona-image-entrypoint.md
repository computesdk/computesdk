---
"@computesdk/daytona": patch
---

Accept an `entrypoint` create option that replaces a registry image's entrypoint on an image boot (e.g. `['sleep', 'infinity']`). Booting `docker:27-dind` with its own entrypoint makes the ComputeSDK Actions bring-up command fail on Daytona v2 with `CURSOR_EXPIRED`; with `sleep infinity` it passes.
