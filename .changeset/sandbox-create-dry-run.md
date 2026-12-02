---
"@computesdk/cli": patch
"computesdk": patch
"@computesdk/platform": patch
---

Add sandbox create dry runs. `compute new --dry-run` and `compute instances create --dry-run` send the create with `dryRun: true` and print the plan (placement, rate, estimated cost, hold against balance, the router walk with each entry's verdict, how `auto`/`cheapest` spread creates across managed accounts and at what rate, cooling providers, warm-pool eligibility and replay) without creating anything; `--json` prints the plan and the command exits 1 when it cannot place. The SDK adds `compute.instances.plan(options)` (also `compute.sandbox.plan` and the platform provider's `instances.plan`), taking the same options as create and resolving with a typed `SandboxPlan`; the plan types are exported from `computesdk` and `@computesdk/platform`. Against a server that does not yet support `dryRun`, a plan that comes back as a created sandbox destroys that sandbox and fails with `dry_run_unsupported`.
