---
"computesdk": patch
---

Commands run through the ComputeSDK gateway now report whose time the request spent, as `result.timing`: `{ totalMs, gatewayMs, providerMs, runtimeMs, provider, gateway }`, in whole milliseconds. `gatewayMs` is the gateway's own work, including calls it adds at the provider (`gateway.reconnect`, `gateway.readiness`, …). `providerMs` is the provider doing what was asked (`provider.exec`, `provider.create`, …). `runtimeMs` is a command run through ComputeSDK's in-sandbox Runtime, whose tunnel and run can't be split yet. The three add up to `totalMs`, the platform's own time; your network to it comes on top.

The SDK reads it from the platform's `Server-Timing` header, or from a streamed command's last event. A failed request carries it as `error.timing`. To see creates, pauses and resumes too, pass `platform({ onTiming })`: it's called with `{ method, path, status, timing }` for each timed request, including each attempt the SDK retries. Errors it throws are ignored.

A server that doesn't send it, a 401 or 403, and a command over 790 s (it runs as a tracked process) leave `timing` absent. Nothing else about a result or an error changes.
