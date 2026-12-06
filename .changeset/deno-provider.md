---
"@computesdk/deno": patch
---

Add the Deno Deploy provider. Sandboxes run through Deno's `@deno/sandbox` SDK: `runCommand` streams stdout and stderr over `bash -lc`, the filesystem uses the native file API, `getUrl` publishes a port, and create options map `envs`, `snapshotId`, `labels`, `memory`, `volumes` and `allowNet` onto the SDK's own fields.
