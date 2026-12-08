---
"@computesdk/lithosbox": patch
---

`readdir` now fails on a path that is not a directory instead of listing a regular file as a directory, and a `runCommand` with any `timeout` runs through the streaming exec API so the API kills the command when the timeout passes.
