# @computesdk/givemeanode

## 1.2.37

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.2.36

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.2.35

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.2.34

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.2.33

### Patch Changes

- 4319ef7: Expand standard `RegionClass` values to global areas (`us`, `ca`, `eu`, `ap`, `sa`, `me`, `af` umbrellas and sub-areas), scope `regionIdsFor()` strictly to each umbrella's own sub-areas, add `catalog()` to `RegionManager` / `RegionResolver` for config-independent region discovery on `per-account` providers, and update provider adapters with verified global regions and `catalog()` declarations.
- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.2.32

### Patch Changes

- Updated dependencies [47a8b0a]
  - computesdk@4.1.32
  - @computesdk/provider@2.1.38

## 1.2.31

### Patch Changes

- computesdk@4.1.31
- @computesdk/provider@2.1.37

## 1.2.30

### Patch Changes

- Updated dependencies [a0cef93]
  - computesdk@4.1.30
  - @computesdk/provider@2.1.36

## 1.2.29

### Patch Changes

- Updated dependencies [1458aba]
  - computesdk@4.1.29
  - @computesdk/provider@2.1.35

## 1.2.28

### Patch Changes

- Updated dependencies [315fe3d]
- Updated dependencies [c2bf480]
  - computesdk@4.1.28
  - @computesdk/provider@2.1.34

## 1.2.27

### Patch Changes

- eeeb0f4: Declare documented US sandbox placement and accept native region selection for MIOSA, Railway, Sail and Uno. Discover regional account placement from the configured key, domain or endpoint where supported. Use E2B's configured deployment domain for sandbox, snapshot, template and volume operations.
- Updated dependencies [eeeb0f4]
  - computesdk@4.1.27
  - @computesdk/provider@2.1.33

## 1.2.26

### Patch Changes

- Updated dependencies [bdbea1c]
  - computesdk@4.1.26
  - @computesdk/provider@2.1.32

## 1.2.25

### Patch Changes

- Updated dependencies [b9a5708]
  - computesdk@4.1.25
  - @computesdk/provider@2.1.31

## 1.2.24

### Patch Changes

- Updated dependencies [05ed179]
  - computesdk@4.1.24
  - @computesdk/provider@2.1.30

## 1.2.23

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - computesdk@4.1.23
  - @computesdk/provider@2.1.29

## 1.2.22

### Patch Changes

- 0e5cc47: Add standard `sizeClass` sizes: `xs` and `sm` map to `sandbox-sm`, `lg`, `xl` and `2xl` to `sandbox-md`, `sandbox-lg` and `sandbox-xl`; `md`, `3xl` and snapshot forks are refused.
- Updated dependencies [eaec2cd]
  - computesdk@4.1.22
  - @computesdk/provider@2.1.28

## 1.2.21

### Patch Changes

- Updated dependencies [ce6d638]
  - computesdk@4.1.21
  - @computesdk/provider@2.1.27

## 1.2.20

### Patch Changes

- Updated dependencies [b979719]
  - computesdk@4.1.20
  - @computesdk/provider@2.1.26

## 1.2.19

### Patch Changes

- Updated dependencies [1fc7e73]
  - computesdk@4.1.19
  - @computesdk/provider@2.1.25

## 1.2.18

### Patch Changes

- computesdk@4.1.18
- @computesdk/provider@2.1.24

## 1.2.17

### Patch Changes

- Updated dependencies [8e11040]
  - @computesdk/provider@2.1.23
  - computesdk@4.1.17

## 1.2.16

### Patch Changes

- e6d322d: Read files above the exec output limit in bounded base64 chunks without splitting UTF-8 characters or returning truncated content. Encode large writes one command at a time instead of retaining the complete base64 command list.

## 1.2.15

### Patch Changes

- 1904e82: Split `filesystem.writeFile` content larger than one exec can carry into appended slices (the exec channel voided any command over ~112 KiB with `exec_channel_lost`), and report voided/cancelled exec results with their cause instead of a generic failure.
- 1904e82: Declare snapshot capabilities: a snapshot keeps the running source's whole rootfs, memory and processes, and does not stop it.
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [1904e82]
- Updated dependencies [4924af5]
  - @computesdk/provider@2.1.22
  - computesdk@4.1.16

## 1.2.14

### Patch Changes

- Updated dependencies [24803d6]
  - computesdk@4.1.15
  - @computesdk/provider@2.1.21

## 1.2.13

### Patch Changes

- Updated dependencies [2bd2e7d]
- Updated dependencies [0a54571]
  - @computesdk/provider@2.1.20
  - computesdk@4.1.14

## 1.2.12

### Patch Changes

- Updated dependencies [f062b5d]
  - @computesdk/provider@2.1.19

## 1.2.11

### Patch Changes

- Updated dependencies [ce95b5c]
  - @computesdk/provider@2.1.18

## 1.2.10

### Patch Changes

- Updated dependencies [4930f49]
  - @computesdk/provider@2.1.17

## 1.2.9

### Patch Changes

- Updated dependencies [cbabd5a]
- Updated dependencies [a3de4ae]
- Updated dependencies [2c5eb0c]
  - @computesdk/provider@2.1.16

## 1.2.8

### Patch Changes

- Updated dependencies [d7d8efc]
- Updated dependencies [1b639da]
  - computesdk@4.1.13
  - @computesdk/provider@2.1.15

## 1.2.7

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 1.2.6

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 1.2.5

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 1.2.4

### Patch Changes

- 7240d21: feat: sandbox egress router — `egress` option on `CreateSandboxOptions` plus a self-contained on-box MITM shim that terminates TLS for credentialed hosts and relays decrypted requests to an off-box credential injector; `sandbox.egress` reports `{ proxyUrl, caCertPath }` and `sandboxEgressEnvVars()` maps it to `HTTPS_PROXY`/`ALL_PROXY`/CA cert env vars
- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 1.2.3

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 1.2.2

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 1.2.1

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 1.2.0

### Minor Changes

- d578e4d: One HTTP/2 session per provider on Node, opened when the provider is constructed (nothing is sent on it until the first operation; `warm: 'prime'` pays the fast-token prime up front as well), every request a stream on it. An idle session does not keep the process alive, and `GmnClient.close()` lets it go. A burst of 100 concurrent creates over `fetch` opened 100 TLS connections whose handshakes ran one after another on the one thread; over one session the same burst measured a 40 ms median time-to-interactive against 211 ms, from us-east-1. `fetch` stays the fallback where `node:http2` is missing or a session cannot be opened, and is selected by an injected `fetch`; `transport: 'fetch' | 'http2' | 'auto'` chooses explicitly.

  `fastToken` defaults to `absorb` again: the door has answered a `gmnt_` token from memory since the day `prime` became the default, and the prime itself is a workspace listing that crosses to the database (113 to 140 ms). Measured from us-east-1 at 100 concurrent creates over one session, 56 to 106 ms median time-to-interactive with no prime against 166 ms waiting on one. `warm: 'prime'` and `fastToken: 'prime'` keep the warm-up for callers who want it.

## 1.1.2

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 1.1.1

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 1.1.0

### Minor Changes

- 7ff592a: `fastToken` now defaults to `prime`: one cheap, single-flighted warm-up request per process, so even the first creates of a burst present the signed credential instead of each paying the authentication read. Pass `fastToken: 'absorb'` to keep the previous behaviour (no extra request; the first request pays the ordinary cost).

## 1.0.2

### Patch Changes

- 88e078e: Surface the API's error message instead of `[object Object]`.

  The door answers a refusal with `{"error": {"code", "message"}}`, but the
  client ran `String()` over that object, so every non-2xx response arrived
  with its explanation discarded. Since the check sits in the shared request
  path, this affected every operation: create, exec, fork, snapshot and
  prepare-image.

## 1.0.1

### Patch Changes

- d0d29df: Add givemeanode provider
- d0d29df: givemeanode: map `vcpus`/`cpus`/`resources.vcpus` onto named instance types, surface the door's 1 MiB stdout truncation on stderr, fall back to the service token when a signed credential is refused early, keep the request deadline over the response body, refuse a plaintext `baseUrl`, and treat `memory` as decimal MB.
