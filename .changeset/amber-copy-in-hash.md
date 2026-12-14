---
'@computesdk/amber': patch
---

`copyIn` no longer hashes the whole file before it sends the request. It hashes each batch of frames from the bytes that went to the socket, right after they went, so the hash runs while the network carries the data. Each byte is hashed once, in order. A small file that goes in the request body is hashed from that body once the Door takes it. A caller that changes its buffer during the call cannot make the digest differ from the bytes sent. The End frame is still checked against the size and SHA-256 of the bytes sent, and a mismatch still fails with `Amber copy-in integrity check failed`.
