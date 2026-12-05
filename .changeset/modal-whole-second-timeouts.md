---
'@computesdk/modal': patch
---

Round `timeout` up to whole seconds on create and on `runCommand`. Modal rejects a `timeoutMs` that isn't a multiple of 1000, so a millisecond deadline such as `100798` used to fail before the command started.
