---
"computesdk": patch
"@computesdk/provider": patch
---

Platform sandboxes no longer fail silently in benchmarks:

- A command killed at its `timeout` has `timedOut: true` on its result. It still exits 124, but a command that exits 124 on its own no longer looks the same. The shell and streamed-process helpers that adapters share set it too. A platform command with a timeout over 790 s that is killed at it now exits 124 as well, instead of 128.
- A result whose output was cut to its last 1 MiB has `truncated: true` and the full `stdoutBytes`/`stderrBytes`, and the SDK logs a warning.
- `instances.list()` includes paused sandboxes, which are still billed for storage. `getInfo()` reports a paused sandbox as `stopped` (it used to say `running`), with `metadata.platformStatus: 'paused'` and `metadata.pausedAt`. Metadata also carries the `region` and the `requestedImage`.
