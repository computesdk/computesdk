---
'@computesdk/amber': patch
---

Add volumes: `compute.volume.create`, `get`, `list`, and `delete`, and one volume mount when a sandbox is created, by volume handle, ID, or name. A volume holds 1 to 64 GiB, and 4 GiB when no size is given. `sandbox.destroy()` waits for the host to give the volume back, for up to 5 seconds, or less if the client timeout is shorter, so the next sandbox can usually mount the volume at once. If the host still holds the volume for a moment, or cannot take the volume yet, a create asks the site again for a new pass, within the create's timeout. A snapshot of a sandbox that holds a volume leaves the volume out.
