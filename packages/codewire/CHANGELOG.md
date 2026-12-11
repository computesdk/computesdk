# @computesdk/codewire

## 0.1.2

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.1.1

### Patch Changes

- 90a3803: Add `@computesdk/codewire` sandbox provider for Codewire Cloud Hypervisor VM (`standard`) and `gvisor` sandboxes, supporting command execution, binary filesystem APIs, memory-preserving pause/resume, live VM snapshots/forks, and preview URLs.
