---
'@computesdk/amber': patch
---

`copyIn` no longer hashes the whole file before it sends the request. It hashes each batch of frames right after the batch goes to the socket, so the hash runs while the network carries the data. Each byte is hashed once, in order. A small file that goes in the request body is hashed once the request is sent. The End frame is still checked against the size and SHA-256 of the bytes sent, and a mismatch still fails with `Amber copy-in integrity check failed`.
