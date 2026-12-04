---
'@computesdk/agent37': patch
---

`getUrl({ public: true })` returns a port's existing public URL instead of failing with 409 `public_port_exists` when the port already has one.
