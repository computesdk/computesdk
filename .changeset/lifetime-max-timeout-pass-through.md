---
"@computesdk/render": patch
---

Lifetime metadata is information only. `lifetime.maxMs` is the provider's known maximum timeout: the longest time a sandbox can run before the provider ends it. For plan-dependent limits, `maxMs` is the lowest plan, and every plan is listed in `maxMsByPlan`. `unbounded` means the provider documents no maximum timeout. `unknown` means no maximum is documented. Idle stops, spend caps, credit pools, and spot interruption are not part of this value.

The SDK no longer refuses or shortens a timeout or extension because of its length. Adapters send the requested value to the provider, which accepts or rejects it. Core checks only invalid or non-positive values and an explicit `minLifetimeMs`. The adapters that clamped or refused long timeouts now pass them through. The idle-timer and default-timeout overrides are removed from Daytona and E2B. Heaven is `unknown`, because the service shuts down on December 24, 2026. Instabox declares the Free plan's 2-hour maximum run.
