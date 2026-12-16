---
"computesdk": patch
"@computesdk/provider": patch
---

Shell-tier jobs (`runCommandViaShell`, `startShellProcess`) start in a new session with perl's `POSIX::setsid` when the box has no `setsid` (stock macOS, e.g. Offstage), instead of refusing the job. `SHELL_TIER_TOOLS` no longer lists `setsid`; the launch probe needs `setsid` or `perl`.
