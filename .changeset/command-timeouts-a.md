---
"@computesdk/agent37": patch
"@computesdk/archil": patch
"@computesdk/arker": patch
"@computesdk/aws": patch
"@computesdk/brezel": patch
"@computesdk/briq": patch
"@computesdk/buddy": patch
---

`runCommand({ timeout })` now follows the command-timeout contract: a command with no timeout is never stopped early, and a timeout kills the command and returns exit code 124.

- agent37: a timeout runs the command under coreutils `timeout` in the instance (before, only the HTTP wait was abandoned and an error was thrown). A foreground command with no timeout, or one over 4 minutes, runs as a shell job, because one exec request can't outlast Node's 300 s `fetch` wait or Agent37's 15-minute exec limit.
- archil: in exec (disk) mode, `timeout` now kills the command (coreutils `timeout`, exit 124). Before, it was ignored.
- arker: a command that hits its timeout returns exit code 124 instead of throwing.
- aws (agentcore): a command with no timeout, or one over 14 minutes, runs as a shell job, because a synchronous `executeCommand` request ends at 15 minutes.
- brezel: a command with no timeout is no longer stopped at the sandbox's lifetime or 5 minutes. With no timeout, or one over Brezel's one-hour command limit, it runs as a shell job. A command Brezel stops at its timeout returns 124.
- briq: a command with no timeout runs as a shell job instead of being stopped at Briq's one-hour exec maximum.
- buddy: a foreground command with no timeout runs as a shell job instead of ending with 124 at 60 s on the synchronous `exec` route. A timeout over Buddy's 90-minute `execs` limit runs as a shell job too.
