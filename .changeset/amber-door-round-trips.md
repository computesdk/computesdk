---
'@computesdk/amber': patch
---

Reduce Door round trips for sandbox commands, writes, and snapshot deletion. Default to a single background session and suspend prewarming for large batches. Reuse TLS tickets and clean HTTP connections while checking the Door's signed certificate pins. Forward sandbox leases to the Door and accept a provisioned Linux username at provider or sandbox creation. Run commands as root with `user: 'root'`, in the provider config or in one create, or with `asRoot` on one native command. The sandbox keeps its person, and a background command cannot run as root. Send a command or copy whose frames fit in 64 KiB in the body of one request, so the Door connection and its session serve the next request. Fall back to a frame stream for larger copies and for Amber hosts from before this change.
