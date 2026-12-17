# @computesdk/cloud-run

## 0.1.49

### Patch Changes

- @computesdk/gcp@0.1.33

## 0.1.48

### Patch Changes

- Updated dependencies [dc98d11]
- Updated dependencies [9ba7047]
  - @computesdk/gcp@0.1.32

## 0.1.47

### Patch Changes

- @computesdk/gcp@0.1.31

## 0.1.46

### Patch Changes

- @computesdk/gcp@0.1.30

## 0.1.45

### Patch Changes

- @computesdk/gcp@0.1.29

## 0.1.44

### Patch Changes

- @computesdk/gcp@0.1.28

## 0.1.43

### Patch Changes

- @computesdk/gcp@0.1.27

## 0.1.42

### Patch Changes

- @computesdk/gcp@0.1.26

## 0.1.41

### Patch Changes

- @computesdk/gcp@0.1.25

## 0.1.40

### Patch Changes

- @computesdk/gcp@0.1.24

## 0.1.39

### Patch Changes

- @computesdk/gcp@0.1.23

## 0.1.38

### Patch Changes

- @computesdk/gcp@0.1.22

## 0.1.37

### Patch Changes

- @computesdk/gcp@0.1.21

## 0.1.36

### Patch Changes

- @computesdk/gcp@0.1.20

## 0.1.35

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - @computesdk/gcp@0.1.19

## 0.1.34

### Patch Changes

- Updated dependencies [eaec2cd]
  - @computesdk/gcp@0.1.18

## 0.1.33

### Patch Changes

- @computesdk/gcp@0.1.17

## 0.1.32

### Patch Changes

- @computesdk/gcp@0.1.16

## 0.1.31

### Patch Changes

- @computesdk/gcp@0.1.15

## 0.1.30

### Patch Changes

- @computesdk/gcp@0.1.14

## 0.1.29

### Patch Changes

- @computesdk/gcp@0.1.13

## 0.1.28

### Patch Changes

- Updated dependencies [e6d322d]
  - @computesdk/gcp@0.1.12

## 0.1.27

### Patch Changes

- Updated dependencies [c9718e9]
- Updated dependencies [c9718e9]
- Updated dependencies [c9718e9]
  - @computesdk/gcp@0.1.11

## 0.1.26

### Patch Changes

- Updated dependencies [1904e82]
  - @computesdk/gcp@0.1.10

## 0.1.25

### Patch Changes

- Updated dependencies [fc62a65]
  - @computesdk/gcp@0.1.9

## 0.1.24

### Patch Changes

- Updated dependencies [9a96346]
  - @computesdk/gcp@0.1.8

## 0.1.23

### Patch Changes

- @computesdk/gcp@0.1.7

## 0.1.22

### Patch Changes

- @computesdk/gcp@0.1.6

## 0.1.21

### Patch Changes

- @computesdk/gcp@0.1.5

## 0.1.20

### Patch Changes

- @computesdk/gcp@0.1.4

## 0.1.19

### Patch Changes

- @computesdk/gcp@0.1.3

## 0.1.18

### Patch Changes

- @computesdk/gcp@0.1.2

## 0.1.17

### Patch Changes

- 06db519: Deprecated: `@computesdk/cloud-run` is now a thin re-export of `@computesdk/gcp/cloud-run`. Existing imports and `npx @computesdk/cloud-run` keep working; switch to `@computesdk/gcp/cloud-run`.
- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [06db519]
  - @computesdk/gcp@0.1.1

## 0.1.16

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.1.15

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.1.14

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.1.13

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.1.12

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.1.11

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.1.10

### Patch Changes

- 0732fed: Add `execution: "persistent"` mode to the Archil provider: `create` provisions a
  persistent Archil sandbox VM (waited to `running`), `runCommand` uses the
  sandbox's interactive process API over a short-lived WebSocket connection
  (fresh connection URL per command), `getById` auto-resumes paused sandboxes,
  `destroy` deletes the sandbox, and `getUrl` resolves published endpoints.
  Default `execution: "exec"` behavior is unchanged.

  Also adds `ephemeral?: boolean` to the shared `CreateSandboxOptions` as the
  standard flag for providers with both ephemeral and persistent compute
  surfaces, and wires it through every dual-mode provider:

  - Archil: `ephemeral: true` -> exec-mode disk handle, `false` -> persistent VM.
  - Upstash: `ephemeral` -> `EphemeralBox`/`Box` (unchanged semantics, now typed).
  - Cloud Run: `ephemeral` overrides configured `executionMode` per sandbox
    (`true` -> `ephemeral`, `false` -> `stateful`).
  - Freestyle: `ephemeral` overrides configured `persistent` per sandbox
    (`true` -> deleted on stop, `false` -> kept).

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.1.9

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.1.8

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.1.7

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.1.6

### Patch Changes

- 028d47f: Add an explicit Cloud Run execution mode option with ephemeral `sandbox do` execution as the default and opt-in stateful `sandbox run`/`exec`/`delete` sessions.

## 0.1.5

### Patch Changes

- 1267b65: Configure the Cloud Run gateway setup command with benchmark-ready CPU, memory, concurrency, scaling, session affinity, and CPU boost settings.

## 0.1.4

### Patch Changes

- 90764f1: Use `sandbox do` for Cloud Run command execution instead of detached `run` sessions and `exec`.

## 0.1.3

### Patch Changes

- f2e71b2: Document that the remote Cloud Run gateway is intended to be publicly invokable and protected by the gateway secret.

## 0.1.2

### Patch Changes

- 96a248a: Use writable Cloud Run sandbox sessions in the gateway, fix bundled gateway resolution for setup, and add a credentialed smoke test.

## 0.1.1

### Patch Changes

- ec1be06: Add a Google Cloud Run Sandboxes provider and register it in the workbench provider list.

## 0.1.0

### Patch Changes

- Initial Cloud Run Sandboxes provider.
