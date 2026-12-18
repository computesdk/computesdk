---
"@computesdk/lithosbox": patch
---

New `capacityRetryMs` config: how long a create keeps retrying LithosBox's "no capacity" answer (503 `capacity`), default 60 seconds as before. `0` gives up on the first one, for a caller with somewhere else to place the sandbox (the ComputeSDK router fails over to its next provider instead of waiting a minute).
