---
"@computesdk/k8s": patch
---

Honor `runCommand` `timeout` (closes the exec socket and returns exit code 124) and stdout/stderr callbacks, and fix env/cwd/background composition so env vars apply to the command itself and background mode wraps the whole command in `nohup sh -c`.
