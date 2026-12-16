---
"@computesdk/offstage": patch
"@computesdk/opencomputer": patch
"@computesdk/orble": patch
"@computesdk/platinum": patch
"@computesdk/promigence": patch
"@computesdk/quilt": patch
"@computesdk/render": patch
"@computesdk/run-cloud": patch
"@computesdk/runtime": patch
---

Command timeouts follow the `runCommand({ timeout })` contract. A command with no `timeout` is no longer stopped by a vendor default. OpenComputer (60 s SDK default), Orble (600 s), Quilt (30 s minit default) and Platinum (30 s default, 85 s cap) now run it as a shell job. Run Cloud drops its 300 s adapter default. Offstage sends its 30-minute maximum instead of the 10-minute default. A `timeout` over a vendor's per-exec cap goes through the shell tier on Orble and Platinum instead of being cut to the cap. On Offstage, which has no shell tier on macOS, it is refused. Timed-out commands now return 124 in more cases: OpenComputer kills a command whose client wait ran out instead of throwing `ExecTimeoutError`. Promigence maps `timedOut` results and its streaming watchdog's kill. Render maps `timeout -k`'s 137 and a stream cut after the deadline. Platinum maps a timed-out exec. Run Cloud maps a kill at `timeout_seconds`. Runtime no longer refuses command timeouts over 24 hours, a cap the API does not have.
