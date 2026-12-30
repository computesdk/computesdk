---
"computesdk": patch
"@computesdk/daytona": patch
"@computesdk/namespace": patch
"@computesdk/cli": patch
---

Daytona and Namespace boot macOS through the standard `os` option. Daytona creates Macs with `createMacos` from `base-macos` (or a captured macOS image named as `templateId`) on Macs the organization reserves, sized `lg`, `xl` and `2xl` in Mac cores, always with an explicit lifetime; a create with no reserved Mac free fails naming Daytona's code (`NO_FREE_SLOT`, `NO_ACTIVE_RESERVATION`, …). Namespace boots bare Apple silicon Macs with no container, sized `lg` (6x14), `xl` (12x28) and `2xl` (16x56), runs commands on the Mac through `/bin/sh` with a usable `PATH`, keeps create-time envs in `~/.computesdk/env`, and refuses the Linux container's options on a Mac. Both declare `os` in `./metadata`, and their size resolvers read `os: 'macos'` so metadata callers get Mac shapes. `applyOsPatch` merges nested native OS options (Namespace's `instanceOptions.shape.os`) beside a caller's own instead of refusing them. The CLI's `--os` help describes Mac sizes.
