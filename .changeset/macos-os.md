---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/tuist": patch
"@computesdk/offstage": patch
"@computesdk/cli": patch
---

Add the standard `os` create option (`linux` or `macos`) and the `provider.os` declaration. Adapters boot Linux unless they declare otherwise; Tuist declares Linux and macOS (`os: 'macos'` sets `platform: 'darwin'`) and Offstage declares macOS only. The OS is resolved before the size, `compute` skips providers that cannot boot it, and the hosted platform forwards it. Tuist and Offstage gain `./metadata` entry points; Tuist now declares `getExpiresAt` and its command limit, without which it could not be constructed. The CLI takes `--os` on `create`, `run` and `route`, and `sandboxes settings set --os` sets the org's Sandboxes OS rule (what a create that names no OS boots), which `sandboxes settings` shows.
