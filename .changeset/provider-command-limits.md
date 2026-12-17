---
"@computesdk/render": patch
---

Declare how long one foreground command can run on each sandbox provider (`sandbox.commandLimit` / `instances.commandLimit`), alongside the lifetime declaration.

- New `DeclaredCommandLimit` type: `maxMs` when a vendor limit, SDK or HTTP timeout, or adapter constant caps a command even with a longer `timeout`; `unbounded` when the vendor states no limit or the adapter is self-hosted; `routed` for the platform provider; otherwise `unknown`. `defaultMs` records where an untimed command is stopped.
- Declaration only: no adapter changes how commands run. Each value cites its source next to the declaration, and the offline conformance suite checks every adapter declares exactly one kind.
- `docs/reference/sandbox-lifetimes.md` gains a "One command" column.
