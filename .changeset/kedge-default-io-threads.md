---
"@computesdk/kedge": patch
---

Turn on `preconnect` by default, and use two worker threads by default on machines with four or more CPUs, so bursts of sandboxes start sooner. With a token in the environment, both start on import. Set `KEDGE_PRECONNECT=0` to wait for the first request, or `KEDGE_IO_THREADS=0` to never start threads. Fix failed connections from networks without IPv6 that are more than 25 ms from Kedge.
