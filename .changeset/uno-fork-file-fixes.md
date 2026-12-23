---
"@computesdk/uno": patch
---

A fork of a sleeping machine puts it back to sleep even when the disk flush fails; a file written in parts is never renamed into place if a part was not written; a file read waits two minutes for an answer and then a time sized by the file, not a flat 15 minutes.
