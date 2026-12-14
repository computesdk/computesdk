---
'computesdk': patch
---

Platform provider: `create({ egress })` no longer throws "supports size, or cpus/memoryMb/diskMb". It sends `egress: true` to the platform (never the injector URL or token), and the factory starts the router as on other providers. `getById` now skips probing the sandbox for the router's pointer file when the platform reports `egress: false`, which saves one file read per reconnect for sandboxes created without a router. Providers can opt in through the new optional `egressRequested` instance method.
