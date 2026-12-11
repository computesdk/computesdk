---
"@computesdk/sprites": minor
---

Support Sprites S2 organizations alongside v1. The adapter detects each sprite's backend and, on S2, runs commands over WebSocket exec (so long silent commands aren't cut off) and adds `sizeClass` sizing (`config.max_cpus` / `config.max_ram_gb`), OCI images, snapshots (checkpoint and fork, surviving source deletion), memory-preserving pause/resume, and a suspend-based idle policy. File operations run over exec on S2. Create-time `envs` now reach commands on both backends.
