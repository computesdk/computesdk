---
"computesdk": minor
"@computesdk/cli": minor
---

Sandbox groups: create N sandboxes together and get them back once all are ready.

- SDK: `compute.instances.createMany({ count, spares, readyTimeoutMs, deadlineMs, maxAttempts, ...createOptions })` creates a group through the ComputeSDK platform router (`POST /api/v1/sandboxes/groups`), waits until it is ready, and returns ordinary instance handles plus `release()`. `spares` starts extras and keeps the first `count` ready; with `deadlineMs`, slow and failed creates are replaced until then. A group with nothing ready throws `InstanceGroupError` with the reason. Other providers refuse `createMany`.
- CLI: `compute new --count N [--spares --ready-timeout --deadline --max-attempts]` creates a group and prints the ready sandbox IDs (`-q` prints only the IDs); `compute sandboxes group <id> [--wait | --release]` reads, waits for, or releases one.
