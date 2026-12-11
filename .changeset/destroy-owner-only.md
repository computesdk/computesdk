---
'computesdk': patch
---

Destroy only attempts the provider that owns the instance. Falling back to another provider after a failed destroy could report success while the real instance kept running and billing.
