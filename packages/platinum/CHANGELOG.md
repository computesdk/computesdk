# @computesdk/platinum

## 1.0.13

### Patch Changes

- 29c938f: Add a native filesystem, snapshots, volumes, pause/resume and lifetimes to the Platinum provider, on `@platinum-dev/sdk` 0.13.2.

  - `timeout` now sets a hard lifetime (`ttl_seconds`): the sandbox is deleted when it expires. Before, `timeout` was ignored and sandboxes had no lifetime. A `timeout` over 24 h is refused; `extendLifetime` keeps a sandbox alive longer.
  - File I/O goes through Platinum's files API, with big files written in parts and read in parallel ranges.
  - `snapshot` creates, lists and deletes disk-only snapshots, and `snapshotId` creates a sandbox from one.
  - `volume` manages volumes that create-time `volumes` mount. A new volume is `block` (each mount its own copy, at disk speed; changes move as commits) unless the create's `type` or the `volumeType` setting says `sharedfs` (one live file system for every mount).
  - `pause`/`resume` keep memory.
  - With the hosted API, calls about a sandbox go to its own region's API host; with any other `apiUrl`, every call stays on it.
  - Create options that are not ComputeSDK's own go to `POST /v1/sandboxes` as given, so any Platinum create field works without an adapter release; ComputeSDK's own options are never sent as they are.
  - `template` builds a template from an image, lists templates and deletes them.
  - computesdk@4.1.37
  - @computesdk/provider@2.1.43

## 1.0.12

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.11

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.10

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.9

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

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

- a88dd0d: Add the Platinum provider, backed by Platinum microVM sandboxes through `@platinum-dev/sdk`.
