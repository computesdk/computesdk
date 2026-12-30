---
"@computesdk/getrollouts": minor
---

Files go through the sandbox's file API instead of base64 over shell commands, so reads and writes are binary-safe and large files no longer time out. Commands run as `root` by default (new `user` option). Add volumes: `volume.create`, `get`, `list`, `delete`, and `create({ volumes })` mounts them.
