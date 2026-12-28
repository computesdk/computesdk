---
"@computesdk/codesandbox": patch
---

Fix `getUrl` to use the CodeSandbox host shape (`<sandboxId>-<port>.csb.app`) instead of `<sandboxId>.<cluster>.csb.app:<port>`, and mint/cache a preview token for private sandboxes so their URLs are reachable.
