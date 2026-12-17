# @computesdk/agentcore

## 0.1.49

### Patch Changes

- Updated dependencies [96b37b4]
  - @computesdk/aws@1.0.38

## 0.1.48

### Patch Changes

- @computesdk/aws@1.0.37

## 0.1.47

### Patch Changes

- Updated dependencies [9ba7047]
  - @computesdk/aws@1.0.36

## 0.1.46

### Patch Changes

- Updated dependencies [6bbe60d]
  - @computesdk/aws@1.0.35

## 0.1.45

### Patch Changes

- @computesdk/aws@1.0.34

## 0.1.44

### Patch Changes

- Updated dependencies [1e8149c]
  - @computesdk/aws@1.0.33

## 0.1.43

### Patch Changes

- @computesdk/aws@1.0.32

## 0.1.42

### Patch Changes

- Updated dependencies [6329d59]
  - @computesdk/aws@1.0.31

## 0.1.41

### Patch Changes

- Updated dependencies [d6a8a47]
  - @computesdk/aws@1.0.30

## 0.1.40

### Patch Changes

- @computesdk/aws@1.0.29

## 0.1.39

### Patch Changes

- @computesdk/aws@1.0.28

## 0.1.38

### Patch Changes

- Updated dependencies [82c36a8]
  - @computesdk/aws@1.0.27

## 0.1.37

### Patch Changes

- @computesdk/aws@1.0.26

## 0.1.36

### Patch Changes

- Updated dependencies [655484d]
  - @computesdk/aws@1.0.25

## 0.1.35

### Patch Changes

- @computesdk/aws@1.0.24

## 0.1.34

### Patch Changes

- @computesdk/aws@1.0.23

## 0.1.33

### Patch Changes

- @computesdk/aws@1.0.22

## 0.1.32

### Patch Changes

- Updated dependencies [34124e2]
  - @computesdk/aws@1.0.21

## 0.1.31

### Patch Changes

- Updated dependencies [06d4bab]
- Updated dependencies [deba50c]
  - @computesdk/aws@1.0.20

## 0.1.30

### Patch Changes

- Updated dependencies [2ff9301]
  - @computesdk/aws@1.0.19

## 0.1.29

### Patch Changes

- 0f42396: Refresh package descriptions and READMEs with current ComputeSDK branding, provider links, and setup instructions.
- Updated dependencies [0f42396]
  - @computesdk/aws@1.0.18

## 0.1.28

### Patch Changes

- @computesdk/aws@1.0.17

## 0.1.27

### Patch Changes

- @computesdk/aws@1.0.16

## 0.1.26

### Patch Changes

- @computesdk/aws@1.0.15

## 0.1.25

### Patch Changes

- @computesdk/aws@1.0.14

## 0.1.24

### Patch Changes

- @computesdk/aws@1.0.13

## 0.1.23

### Patch Changes

- @computesdk/aws@1.0.12

## 0.1.22

### Patch Changes

- @computesdk/aws@1.0.11

## 0.1.21

### Patch Changes

- @computesdk/aws@1.0.10

## 0.1.20

### Patch Changes

- @computesdk/aws@1.0.9

## 0.1.19

### Patch Changes

- @computesdk/aws@1.0.8

## 0.1.18

### Patch Changes

- @computesdk/aws@1.0.7

## 0.1.17

### Patch Changes

- @computesdk/aws@1.0.6

## 0.1.16

### Patch Changes

- @computesdk/aws@1.0.5

## 0.1.15

### Patch Changes

- @computesdk/aws@1.0.4

## 0.1.14

### Patch Changes

- Updated dependencies [68f3e19]
- Updated dependencies [51ffdd3]
  - @computesdk/aws@1.0.3

## 0.1.13

### Patch Changes

- df6960f: Deprecate `@computesdk/agentcore`: it is now a thin re-export of `@computesdk/aws/agentcore`. Existing imports keep working; switch to `import { agentcore } from '@computesdk/aws/agentcore'`.
- Updated dependencies [df6960f]
- Updated dependencies [a646a73]
- Updated dependencies [2b6f707]
  - @computesdk/aws@1.0.2

## 0.1.12

### Patch Changes

- ef8770f: Docs: update examples to the canonical `compute.instances` API (`Instance*` type names, `instanceId`, `methods.instances`). `compute.sandbox` / `Sandbox*` / `methods.sandbox` remain working deprecated aliases.
- Updated dependencies [ef8770f]
  - @computesdk/provider@2.1.14
  - computesdk@4.1.12

## 0.1.11

### Patch Changes

- aadc200: Rename `compute.sandbox` to `compute.instances` and `Sandbox` to `Instance` across the SDK so the abstraction covers all compute forms (sandbox, VM, baremetal). `kind: 'sandbox' | 'vm' | 'baremetal'` is now a field on `CreateInstanceOptions`, `InstanceInfo`, and provider configs. `compute.sandbox`, `methods.sandbox`, `sandboxId`, and all `Sandbox*` type names remain as deprecated aliases so existing providers and callers keep working unchanged. CLI: `compute sandboxes` is now `compute instances` (`sandboxes`/`sbx` aliases preserved).
- Updated dependencies [aadc200]
  - computesdk@4.1.11
  - @computesdk/provider@2.1.13

## 0.1.10

### Patch Changes

- Updated dependencies [16074f4]
  - @computesdk/provider@2.1.12

## 0.1.9

### Patch Changes

- Updated dependencies [7240d21]
  - computesdk@4.1.10
  - @computesdk/provider@2.1.11

## 0.1.8

### Patch Changes

- Updated dependencies [f1a8578]
  - @computesdk/provider@2.1.10
  - computesdk@4.1.9

## 0.1.7

### Patch Changes

- computesdk@4.1.8
- @computesdk/provider@2.1.9

## 0.1.6

### Patch Changes

- Updated dependencies [7e65fe7]
  - @computesdk/provider@2.1.8
  - computesdk@4.1.7

## 0.1.5

### Patch Changes

- Updated dependencies [0732fed]
  - computesdk@4.1.6
  - @computesdk/provider@2.1.7

## 0.1.4

### Patch Changes

- Updated dependencies [3914faa]
  - computesdk@4.1.5
  - @computesdk/provider@2.1.6

## 0.1.3

### Patch Changes

- Updated dependencies [6ec91ff]
  - @computesdk/provider@2.1.5

## 0.1.2

### Patch Changes

- Updated dependencies [f3fe311]
  - computesdk@4.1.4
  - @computesdk/provider@2.1.4

## 0.1.1

### Patch Changes

- 1b4a65c: Add AWS Bedrock AgentCore Code Interpreter provider. Maps a ComputeSDK sandbox onto an AgentCore Code Interpreter session, with command execution and filesystem support. Authenticates via the standard AWS credential provider chain (environment variables, SSO, named profiles, instance roles), so temporary credentials and profiles work out of the box.
