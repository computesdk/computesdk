---
"@computesdk/blaxel": patch
---

Detect `VOLUME_ALREADY_ATTACHED` create errors whatever the order of code and message (on `error.code`, after the message as @blaxel/core writes it, or before it), so a volume held by a running sandbox fails at once instead of being retried for 3 minutes. When the holder is being deleted, poll it every 250 ms (up to 10 s) and retry the create as soon as it is gone, instead of waiting for the next 3 s retry.
