---
"@computesdk/boxlite": patch
---

Add volume support: map the unified `volume` manager onto BoxLite `/v1/volumes` and unified volume mounts to typed `mounts` on box create. Settle asynchronous stop/start around `pause`/`resume` and poll box status with transient-error tolerance; chunk `readFile` above the 10 MiB exec capture cap; thread a W3C traceparent through each box lifecycle, with an opt-in stderr trace log (`BOXLITE_TRACE_LOG=1`) capturing `x-cloud-trace-context`.
