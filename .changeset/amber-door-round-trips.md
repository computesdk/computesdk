---
'@computesdk/amber': patch
---

Reduce Door round trips for sandbox commands, writes, and snapshot deletion. Default to a single background session and suspend prewarming for large batches. Reuse TLS tickets and clean HTTP connections while checking the Door's signed certificate pins. Forward sandbox leases to the Door and accept a provisioned Linux username at provider or sandbox creation.
