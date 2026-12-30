---
"@computesdk/miosa": patch
---

`runCommand` no longer fails with `another command is executing in this sandbox; retry shortly` when it reaches a sandbox while another command is still running there. This happens most in a sandbox's first moments, while a setup command is still running.

MIOSA sends that refusal, and `SANDBOX_BUSY`, before the command starts, so the command is sent again: after 250ms, then twice as long each time, at most 2s apart. It stops trying after 30s, or at the command's own `timeout` if that's shorter, and then throws MIOSA's refusal as before. No other failure is retried, so a command that may have started never runs twice.

A refused command no longer leaves a timer running for the command's whole budget.
