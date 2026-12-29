---
"@computesdk/sprites": patch
---

On Sprites 2, a command survives a dropped connection: the adapter re-attaches to the running session and resumes its output where it stopped, instead of reporting exit code 1. The first command after `create` reuses the create's connection, which saves a TCP and TLS handshake. A rate-limited create waits as long as Sprites 2 asks instead of a fixed 10 seconds. `destroy` retries dropped, throttled and 5xx requests, and throws if the sprite may still exist instead of ignoring the failure.
