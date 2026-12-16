---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/test-utils": patch
---

Lifetime contract: `create({ timeout })` is checked against the provider's declared lifetime before create (`InstanceLifetimeError`: invalid / exceeds / insufficient / unknown), so compute falls back to a provider that fits. New `minLifetimeMs` create option; `lifetime.routed` for the platform provider, which forwards `minLifetimeMs` and implements `extendLifetime` via `/extend`. `extendLifetime(ms)` is validated against `maxMs`. A command `timeout` of 0 means no timeout, and a provider that never returns past `timeout + 30s` yields exit 124. Adds `lifetimeSeconds`/`lifetimeMinutes` helpers, and conformance tests for the lifetime declaration and buffered command timeouts.
