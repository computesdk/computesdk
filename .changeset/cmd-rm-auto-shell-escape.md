---
"@computesdk/cmd": patch
---

Shell-escape the path in `rm.auto` so `$`, backticks, quotes and backslashes in a path are treated literally instead of being expanded by `sh -c`, and so a path starting with `-` is not parsed as an option.
