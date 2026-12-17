---
"@computesdk/buildpulse": patch
---

create() waits until the sandbox is ready (up to readyTimeoutMs, default 110 s, then deletes it), and retries 429 as well as 503 with Retry-After and jitter. Adds every size (x64-1x to x64-32x, mapped from sizeClass), region selection (us-west-2, us-east-1, eu-central-1, from regionClass, `region` or BUILDPULSE_SANDBOX_REGION) and pause/resume.

Adds volumes: `volume.create`, `get`, `list` and `delete`, and create-time mounts with `volumes: [{ volume, mountPath }]`. A volume is a 1 to 20 GiB ext4 disk that outlives its sandbox, mounted read-write on one sandbox at a time.

Adds `image` on create: a public container image reference (`ubuntu:24.04`) or a sandbox image id. A reference is built into an image the first time an organization uses it, then reused.

Sends a sandbox's calls to its region's own API entry when the region has one (the `apiUrl` GET /api/v1/sandboxes/regions lists), falling back to the main API; `BUILDPULSE_REGION_ROUTING=off` turns it off.
