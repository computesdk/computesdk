# @computesdk/amber

## 1.0.3

### Patch Changes

- fc00233: Add validated non-root sandbox user (`person`) support with per-sandbox home resolution, explicit `pause()`, polling/zero-RTT `waitUntilPaused()`, and `resume()` controls, 1-RTT inline session binding on create and fork, non-blocking bounded Door teardown on `destroy()`, optional parent-directory creation on `copyIn`, and raise the default control-plane and Door request timeout from `30s` to `120s` for high-concurrency burst workloads.

## 1.0.2

### Patch Changes

- 923b3d0: Reduce burst create contention by reusing equivalent provider clients and staging session prewarming.

## 1.0.1

### Patch Changes

- f34970c: Add the Amber Level 0 provider with verified direct transport, commands, resumable native file copies, leases, snapshots, and fork support.
