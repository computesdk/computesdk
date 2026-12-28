---
"@computesdk/uno": patch
---

Files go straight to the server a machine runs on when the account has that channel: large files in parallel compressed parts, small ones in one request. Without the channel, or if it breaks, files go through the API as before.
