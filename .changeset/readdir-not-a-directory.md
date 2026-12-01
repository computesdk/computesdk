---
'@computesdk/isorun': patch
'@computesdk/agent37': patch
---

`filesystem.readdir` now fails with "Not a directory" when the path is a file or missing, instead of returning the file's own `ls` line (Isorun) or an empty list (Agent37). It also lists a symlinked directory's contents rather than the link itself.
