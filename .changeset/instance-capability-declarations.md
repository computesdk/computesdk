---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/test-utils": patch
---

Add three instance declarations to `defineProvider`, exposed on `provider.sandbox`: `concurrentCommands: true` (overlapping `runCommand` calls run at the same time), `ociImages: true` (create's `image` boots any public OCI image) and `docker` (`DockerCapabilities`: the create options that boot an instance with a running Docker daemon). Declaring none means the provider lacks it. The conformance suite checks each declared one live: two overlapping commands start together, `alpine:3.20` boots through `image`, and the declared Docker create runs a container.
