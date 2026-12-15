---
"@computesdk/tangle": patch
---

A Tangle sandbox created with a timeout now lives to it: the adapter sends `idleTimeoutSeconds` equal to `maxLifetimeSeconds`, so the platform's idle suspend no longer stops the box, and any process left running in it, before the timeout.
