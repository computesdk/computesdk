# @computesdk/boxlite

## 1.0.8

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.7

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.6

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.5

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.4

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.3

### Patch Changes

- ff1aa12: Single-flight prefix discovery: `resolvePrefix` now caches the in-flight promise instead of only the resolved value, so concurrent cold-cache callers share one `GET /v1/me` instead of stampeding it inside the timed create window (burst concurrency 100 previously fired up to 100 simultaneous discovery requests). Failed discoveries evict the cached promise so the next caller retries.

## 1.0.2

### Patch Changes

- cdc99ea: Keep `writeFile` chunks under Linux's 128 KiB `MAX_ARG_STRLEN` limit and write to a sibling temp file before atomically renaming over the destination (removing the temp file on failure so failed uploads never erase existing files). Overwrites now preserve the destination's permission bits, resolve and atomically update symlink targets without replacing the link, and reject directory paths with an "Is a directory" error.

## 1.0.1

### Patch Changes

- 8ebca48: Add BoxLite provider: hardware-isolated micro-VMs over the BoxLite REST API, with synchronous exec, lazy VM boot, size-class mapping, and a busybox-safe shell filesystem.
