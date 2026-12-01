---
"@computesdk/orble": patch
"computesdk": patch
"@computesdk/briq": patch
---

`getUrl({ port, newToken: true })` replaces a token port's token and returns the new URL, so URLs handed out before stop working. Orble supports it and throws for a port that isn't shared by token; other providers and the gateway throw instead of returning the old URL. Providers opt in with `replacesUrlTokens: true`.
