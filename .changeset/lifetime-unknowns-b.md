---
"@computesdk/codesandbox": patch
"@computesdk/codewire": patch
"@computesdk/collimate": patch
"@computesdk/createos-sandbox": patch
"@computesdk/ec2-firecrab": patch
"@computesdk/freestyle": patch
---

Resolve unknown lifetimes. codesandbox, codewire, createos-sandbox, ec2-firecrab and freestyle are now `unbounded` (cited no-TTL modes); collimate declares its tier session cap (24 h Pro, 1 h Demo). create maps `timeout` to the native lifetime field where one exists (codewire TTL, createos `timeout_minutes` up to 24 h, freestyle `ttlSeconds`). Collimate and ec2-firecrab gain native pause/resume. `getInfo().timeout` reports the real lifetime (0 when none). Commands are no longer killed by an adapter default when no timeout is given (ec2-firecrab, freestyle). Long collimate commands run past the 1 h exec cap.
