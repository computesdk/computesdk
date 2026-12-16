---
"@computesdk/leap0": patch
"@computesdk/lelantos": patch
"@computesdk/lightning": patch
"@computesdk/lithosbox": patch
"@computesdk/lizard": patch
"@computesdk/maritime": patch
"@computesdk/microsandbox": patch
"@computesdk/miosa": patch
"@computesdk/namespace": patch
---

`runCommand({ timeout })` now follows the command-timeout contract: a command with no timeout is never stopped early, and a timeout kills the command and returns exit code 124.

- leap0: the leap0 SDK's 300 s request timeout no longer cuts off a command. With no timeout the request may run as long as the sandbox can live (8 h). With a timeout the command runs under coreutils `timeout -s KILL` in the sandbox, and a command killed at its deadline (or a request that outlives it) returns 124 instead of throwing.
- lelantos: e2b's `timeoutMs` only closed the output stream and left the command running. A timeout now kills the command's process group in the sandbox (`timeout -s KILL`) and returns 124.
- lightning: a foreground command with no timeout runs as a shell job too, because the Lightning SDK gives up on any response that stalls past its 30 s read timeout.
- lithosbox: a command with no timeout runs through the streamed exec API instead of the synchronous one, which stops commands after 110 s.
- lizard: a command with no timeout runs as a shell job instead of being stopped at Lizard's 600 s exec maximum.
- maritime: a command with no timeout runs as a shell job instead of being stopped at Maritime's 3,600 s command maximum.
- microsandbox: on cloud sandboxes, `onStdout` / `onStderr` streaming reads the detached worker's output instead of a relay session that drops after about 2 minutes.
- miosa: a command with no timeout sends the 86,400 s exec maximum instead of getting MIOSA's 30 s default. A command MIOSA times out returns 124. With lazy create, only a first command with a timeout of 15 s or less rides in the create request, whose transport stops at 30 s.
- namespace: a command that reaches its timeout returns 124 instead of throwing.
