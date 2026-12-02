---
"computesdk": patch
"@computesdk/platform": patch
---

Sandbox creates and plans through the platform router take per-request routing overrides: `strategy` (`auto` | `cheapest` | `custom`), `byok` (`off` | `first` | `fallback` | `only`), `only` and `ignore` (provider names). They also work in `platform({ defaults })`, and a call's values merge field by field over the defaults. Router options can't be combined with `providerOrder`: a call's `providerOrder` replaces the default router options, and the call's router options replace a default `providerOrder`. To pin one provider and choose whose account pays, use `only: ['e2b']` with `byok`. Previously, passing any of these options threw `The platform provider supports size, or cpus/memoryMb/diskMb`. The org's saved routing settings still apply to anything a request leaves out, and an org with `lockOverrides` refuses these options.
