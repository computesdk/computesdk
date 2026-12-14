---
"computesdk": patch
"@computesdk/provider": patch
"@computesdk/test-utils": patch
---

`LifetimeCapabilities` gains `unbounded: true` for a provider that never ends an instance on its own. A missing `maxMs` alone now means the limit is unknown, not unlimited. `maxMs` is the longest an instance can stay running, extensions included; an idle timer or an expiry that pauses the instance doesn't count. A provider that declares both `maxMs` and `unbounded` fails when it is defined. The `extendLifetime` docs now say that the deadline becomes `ms` from now, and that a vendor that can only add time adds what that takes.
