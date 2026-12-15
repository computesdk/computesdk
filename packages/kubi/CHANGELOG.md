# @computesdk/kubi

## 1.0.14

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.13

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.12

### Patch Changes

- 6bbe60d: `extendLifetime(ms)` now moves a screen's end time to `ms` from now, as the SDK contract says, instead of adding `ms` to the old end time. It never moves the end time earlier and stays within 30 days. `instances.lifetime` now declares the 30-day max.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.11

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.10

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.9

### Patch Changes

- d659371: Run a `runCommand` call that has envs from a 0600 file, so their values are not in the exec call's parameters, which Kubi keeps in the screen's history.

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

- 13dcbc2: Add Kubi provider
