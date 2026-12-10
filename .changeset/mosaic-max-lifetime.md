---
"@computesdk/mosaic": patch
---

Forward `CreateInstanceOptions.timeout` as `max_lifetime_seconds` on `POST /v1/sandboxes` so Mosaic enforces caller-specified sandbox deadlines even while commands remain active, without shortening the create HTTP wait below the caller's timeout when `requestTimeoutMs` is unset.
