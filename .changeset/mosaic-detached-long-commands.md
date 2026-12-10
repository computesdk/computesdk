---
"@computesdk/mosaic": patch
---

- Run long `runCommand` calls (`timeout >= 60_000` ms, non-background) via Mosaic's durable process API (`POST /v1/sandboxes/{id}/processes` + polling `/logs` and `/processes/{id}`) with idempotent starts, OS-agnostic stdin EOF, bounded transient-error retries, best-effort post-start cleanup, and `/exec` fallback when detached start is refused.
- Add `RequestQueue` with opt-in `requestQueuePolicy: 'exec-first'`, abort-while-queued handling, microtask slot reservation, and `diagnostics_channel` telemetry.
- Support direct OCI image boot on `POST /v1/sandboxes` (`options.image` with `:`, `/`, or `@` -> `{ image }` with 210s default timeout and `sizeClass` support; bare names stay on `snapshot_id`).
- Route all guest-served filesystem roots (`/workspace`, `/tmp`, `/app`, `/opt`, `/mnt`, `/home/*`, `/shared/*`) through Mosaic's native files API with in-place 6 MiB append writes, native `exists()`, idempotent `remove()`, `/workspace` root guard, and `0700` `/tmp` staging + null-delimited `readdir` shell fallbacks.
