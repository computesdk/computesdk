---
"computesdk": patch
"@computesdk/cli": patch
---

A platform sandbox's `os` (`linux` or `macos`) is on `SandboxSummary` and `SandboxDetail`, as the platform now reports it on every sandbox; it is absent from older servers. On the CLI, `compute sandboxes options --os macos` lists only providers that boot macOS, with Mac sizes at Mac prices (`--os linux`, or none, lists Linux), size columns run smallest first including `2xlarge` and `3xlarge`, and `sandboxes get` and `list` say `macOS` on a Mac.
