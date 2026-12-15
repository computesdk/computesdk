---
"@computesdk/buildpulse": minor
---

create() waits until the sandbox is ready (up to readyTimeoutMs, default 110 s, then deletes it), and retries 429 as well as 503 with Retry-After and jitter. Adds every size (x64-1x to x64-32x, mapped from sizeClass), region selection (us-west-2, us-east-1, eu-central-1, from regionClass, `region` or BUILDPULSE_SANDBOX_REGION) and pause/resume.

Adds volumes (beta: ask BuildPulse to turn volumes on for your organization): `volume.create`, `get`, `list` and `delete`, and create-time mounts with `volumes: [{ volume, mountPath }]`. A volume is a 1 to 20 GiB ext4 disk that outlives its sandbox, mounted read-write on one sandbox at a time.
