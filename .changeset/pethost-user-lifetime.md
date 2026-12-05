---
"@computesdk/pethost": minor
---

Commands can run as `root`: `user: 'root'` in the provider config sets who every command runs as, and a command's own `user` option overrides it (Pethost's default stays `user`). `deleteAfterSeconds`, in the config or a create, deletes a sandbox that long after its create however busy it is, for a job that must not outlive its budget; `timeout` stays the idle timer. Uses the `pethost` SDK 0.11.1, which on Node calls over one shared HTTP/2 connection per server and resolves names without blocking the event loop.
