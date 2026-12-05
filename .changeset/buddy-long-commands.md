---
'@computesdk/buddy': patch
---

Run shell commands longer than Buddy's 16 KB exec limit. A longer command, counting its `cwd` and `env` wrapping, is written to a script file and run as `bash <file>`; shorter commands and non-shell runtimes are unchanged.
