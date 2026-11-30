---
"@computesdk/orble": patch
---

`getUrl` without `public: true` now shares the port as an Orble token port and returns a URL carrying its token, so it opens in a browser without an Orble sign-in. A `ws`/`wss` URL for a token port throws, since Orble redeems the token with a redirect a WebSocket handshake can't follow.
