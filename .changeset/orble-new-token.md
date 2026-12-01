---
"@computesdk/orble": patch
---

`getUrl({ port, newToken: true })` replaces a token port's token and returns the new URL, so URLs handed out before stop working. It throws for a port that isn't shared by token.
