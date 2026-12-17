# @computesdk/lelantos

## 0.2.43

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 0.2.42

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 0.2.41

### Patch Changes

- 6bbe60d: Lelantos instances declare their default lifetime (300,000 ms) and support `extendLifetime(ms)`, which sets the sandbox to expire `ms` from now.
- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 0.2.40

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 0.2.39

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 0.2.38

### Patch Changes

- 1409fac: Make `list()` return every sandbox. It read a single page from E2B's paginator, so a Lelantos account with more than one page only saw the first.

## 0.2.37

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 0.2.36

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 0.2.35

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 0.2.34

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 0.2.33

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 0.2.32

### Patch Changes

- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 0.2.31

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 0.2.30

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 0.2.29

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 0.2.28

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 0.2.27

### Patch Changes

- 95826a8: Add standard `sizeClass` resolvers: boat (`type` presets for md–2xl), northflank (`deploymentPlan` for xs–2xl), neevcloud and microsandbox (exact CPU/memory for every tier). hopx, kosa8 and lelantos take a `sizeTemplates` config with one template per size and report `unconfigured` for sizes without one.

## 0.2.26

### Patch Changes

- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 0.2.25

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 0.2.24

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 0.2.23

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 0.2.22

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 0.2.21

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 0.2.20

### Patch Changes

- 1904e82: Surface the underlying network error (e.g. `ECONNREFUSED`) instead of a bare `fetch failed` when sandbox creation or a command cannot reach the Lelantos control plane.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 0.2.19

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 0.2.18

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 0.2.17

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 0.2.16

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 0.2.15

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 0.2.14

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 0.2.13

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 0.2.12

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.2.11

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.2.10

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.2.9

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.2.8

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.2.7

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.2.6

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.2.5

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.2.4

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.2.3

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.2.2

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.2.1

### Patch Changes

- 44de339: Fix out-of-the-box connectivity for the Lelantos provider. Previously, with no `domain` configured (the README Quick Start path), the underlying e2b SDK silently fell back to api.e2b.app and every call failed with "Lelantos authentication failed"; `domain` now defaults to `lelantos.ai` as documented. Also, native `lel_<hex>` API keys are now re-prefixed to their `e2b_<hex>` alias before reaching the e2b SDK, whose client-side key-format validation (`^e2b\_[0-9a-f]+# @computesdk/lelantos, enforced since e2b v2.27) rejected them — the Lelantos control plane resolves both forms to the same key.

## 0.2.0

### Minor Changes

- b144c15: Add the initial Lelantos provider package — EU-native Firecracker microVM sandboxes (E2B-API-compatible) with sandbox lifecycle, command execution (real exit codes), filesystem operations, per-port preview URLs, and snapshot/template support. The provider threads `domain` / `apiUrl` through every underlying SDK call and accepts both `lel_` and `e2b_` keys (LELANTOS_API_KEY → E2B_API_KEY fallback).
