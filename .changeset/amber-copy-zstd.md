---
'@computesdk/amber': patch
---

`copyIn` and `copyOut` send their bytes packed with zstd to a host that takes it. The client packs only for a Door whose last answer to a create, a fork or a session said `copy_zstd: true`. A Door from before that never sees `compression`, and its copies go as before. The client needs zstd in `node:zlib`, which Node 22.15 and later has. On an older Node, copies go as they are.

Each frame carries 1 to 65,535 bytes behind a mode byte: 0 for the bytes as they are, 1 for one zstd frame at level 1 with a 64 KiB window. When the packed slice is smaller, it goes packed. Empty frames have no mode byte. An upload that packs into one request body goes in it, so 100 KiB of text can go in a single request. A larger upload packs each slice as it sends it, and a download unpacks each frame as it comes. Random base64 goes as about 75% of its bytes.

The digest of an upload covers the file's own bytes, not the packed ones. A download checks each packed frame: it must be one zstd frame with nothing after it, a window of at most 64 KiB, and 1 to 65,535 bytes inside. Node's decoder takes two frames, or bytes after a frame, so the client measures each frame from its header and its blocks. A frame that breaks a rule ends the copy with `protocol` and is not tried again. A Door that said `copy_zstd` can refuse `compression` after a rollback. If it does, the copy goes again at once as it is. The next copies to that Door also go as they are.
