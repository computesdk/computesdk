# @computesdk/bead

## 0.1.2

### Patch Changes

- 6bbe60d: bead instances declare their default lifetime (300,000 ms) and support `extendLifetime(ms)`, which sets the machine to expire `ms` from now.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.1.1

### Patch Changes

- 6fe3285: Add the bead provider: bead's E2B-compatible API through the `e2b` SDK, with standard sizes mapped to bead's machine sizes.
