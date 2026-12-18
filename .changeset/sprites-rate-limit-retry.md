---
"@computesdk/sprites": patch
---

New `rateLimitRetryMs` config: how long a create keeps retrying Sprites' rate limit (429), default 3 minutes as before. `0` gives up on the first one, for a caller with somewhere else to place the sandbox (the ComputeSDK router fails over to its next provider instead of waiting). A create's API error now carries its HTTP `status`.
