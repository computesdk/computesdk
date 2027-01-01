---
"@computesdk/tangle": patch
---

Add a `user: 'root'` option, on the provider and per create, that runs every command as root inside the sandbox. Without it, commands keep the default user.
