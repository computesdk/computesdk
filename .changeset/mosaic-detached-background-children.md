---
"@computesdk/mosaic": patch
---

Return long (detached) commands once the command exits, even when it leaves background processes running. Previously a command such as `nohup worker & echo started` with a timeout of 60s or more waited until its timeout.
