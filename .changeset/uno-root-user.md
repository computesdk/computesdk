---
"@computesdk/uno": patch
---

feat(uno): add the `user` provider option. `uno({ user: 'root' })` runs commands and file operations as root through the machine's passwordless `sudo`; the default stays the `uno` user.
