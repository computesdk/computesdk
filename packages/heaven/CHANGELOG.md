# @computesdk/heaven

## 1.0.12

### Patch Changes

- 87eaa66: Return a Computer as soon as Heaven confirms it is running during a grouped create. Keep checking the list if the connection drops or the server returns ordinary JSON.
  - computesdk@4.1.37
  - @computesdk/provider@2.1.43

## 1.0.11

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.10

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.9

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.8

### Patch Changes

- 81bb4e2: Send simultaneous creates with matching settings in one request to Heaven. Each caller gets its own Computer as soon as it is running.

## 1.0.7

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.6

### Patch Changes

- 913ff7f: Run up to 512 commands and file transfers at once for one Heaven account, where the provider held them to 16. Heaven raised its own limit from 16 to 512, so a burst of commands across many Computers no longer waits in the provider's queue.

## 1.0.5

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.0.4

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.0.3

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.0.2

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.0.1

### Patch Changes

- e6b5c8c: Add Heaven provider
- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34
