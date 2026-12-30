---
"@computesdk/beam": patch
"@computesdk/blaxel": patch
"@computesdk/namespace": patch
---

Declare `sandbox.docker` in the adapter and its `./metadata` entry, with the create options that boot an instance with a running Docker daemon: Beam's `dockerEnabled`, Blaxel's `blaxel/docker-in-sandbox` image, and Namespace's `dockerSockPath`, which mounts the instance's managed dockerd socket.
