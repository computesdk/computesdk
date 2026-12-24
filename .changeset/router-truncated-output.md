---
"computesdk": patch
---

`runCommand` on Sandbox Router sets `truncated: true` on its result when the platform returned only the end of the output (over 1 MiB per stream, or 4 MiB for commands with a `timeout` over 790 seconds). Before, the start was missing with nothing to show it.
