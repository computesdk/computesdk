---
"@computesdk/arker": patch
---

`runCommand` gives commands a stdout that is not a terminal, as other providers do, so tools that check for one (`[ -t 1 ]`, isatty) print plain output instead of ANSI colours and progress bars. A `cd` or `export` still carries into the next command, and `exit` or a `set -e` failure now ends only the command that ran it, keeping its output.
