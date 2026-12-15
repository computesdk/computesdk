# @computesdk/pethost

## 1.1.5

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.1.4

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.1.3

### Patch Changes

- 6bbe60d: Add `extendLifetime(ms)`: it sets a sandbox's `deleteAfterSeconds` to its age plus `ms`, and leaves a sandbox without a lifetime alone.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.1.2

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.1.1

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.1.0

### Minor Changes

- ccd3567: Commands can run as `root`: `user: 'root'` in the provider config sets who every command runs as, and a command's own `user` option overrides it (Pethost's default stays `user`). `deleteAfterSeconds`, in the config or a create, deletes a sandbox that long after its create however busy it is, for a job that must not outlive its budget; `timeout` stays the idle timer. Uses the `pethost` SDK 0.11.1, which on Node calls over one shared HTTP/2 connection per server and resolves names without blocking the event loop.

## 1.0.8

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.7

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.6

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.5

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.0.4

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.0.3

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.0.2

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.0.1

### Patch Changes

- 18e2b19: Add Pethost provider
