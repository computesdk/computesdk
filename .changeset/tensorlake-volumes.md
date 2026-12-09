---
"@computesdk/tensorlake": patch
---

Add unified volume support (`volume.create`/`get`/`list`/`delete`, create-time `volumes` -> `fileSystems`, and runtime `attachVolume`/`detachVolume`) backed by Tensorlake TLFS (`FilesystemClient`).
