# @computesdk/amber

## 1.0.6

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.5

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.4

### Patch Changes

- 9b4a6b4: Forward an optional `templateId` to Amber as its `template`, validated with the service's own rule for a template name (1 to 64 ASCII letters, digits, dashes and underscores, no dot), and refuse it on a fork, which keeps its parent's disk image. Raise the per-Door unproven dial concurrency to `24` and the per-host idle Door socket capacity to `128` for high-concurrency bursts.

## 1.0.3

### Patch Changes

- fc00233: Add validated non-root sandbox user (`person`) support with per-sandbox home resolution, explicit `pause()`, polling/zero-RTT `waitUntilPaused()`, and `resume()` controls, 1-RTT inline session binding on create and fork, non-blocking bounded Door teardown on `destroy()`, optional parent-directory creation on `copyIn`, and raise the default control-plane and Door request timeout from `30s` to `120s` for high-concurrency burst workloads.

## 1.0.2

### Patch Changes

- 923b3d0: Reduce burst create contention by reusing equivalent provider clients and staging session prewarming.

## 1.0.1

### Patch Changes

- f34970c: Add the Amber Level 0 provider with verified direct transport, commands, resumable native file copies, leases, snapshots, and fork support.
