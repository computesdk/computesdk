---
"@computesdk/tangle": minor
---

Tangle volumes: `compute.volume.create/get/list/delete`, and `volumes: [{ volume, mountPath }]` on create mounts each one read-write at `/mnt/*` or `/data/*`. A volume has one writer at a time and holds up to 10 GiB; deleting its sandbox saves the bytes, and the next sandbox that mounts it, on any host, starts with them. A read-only mount is refused before any request.
