---
"@computesdk/anchorbrowser": patch
---

Map ComputeSDK's `keepAlive` session option to Anchor's `session.timeout.idle_timeout`. With `keepAlive: true` the idle timeout is turned off (`-1`), so a disconnected session stays resumable until its `max_duration` instead of ending after Anchor's 5 minute idle default.
