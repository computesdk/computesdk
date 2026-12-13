---
"@computesdk/docker": patch
---

Honor `runCommand` options (`cwd`, `env`, `timeout`, `background`, and stdout/stderr callbacks) instead of ignoring them, and quote filesystem paths with proper shell escaping (including a `./` prefix for leading-dash paths) so paths containing spaces, `$()`, or backticks are treated literally.
