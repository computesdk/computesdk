---
'@computesdk/amber': patch
---

Site calls go over HTTP/2 when the site chooses h2 by ALPN, as `sandbox.agent.cloud` does. All clients in a process share one TLS connection per site, which carries up to 100 calls at once. Another connection opens only when every connection is full, so 100 creates at once pay one TCP and TLS handshake, not 100. Calls that wait for a connection share one dial. Each connection asks for a 1 MiB stream window and a 4 MiB connection window, so many answers at once do not wait on flow control. An idle connection never keeps Node open, and it closes after 90 seconds. A site that does not offer h2 gets its calls over HTTP/1.1, as before.

A call goes once more, and only once, when the site cannot have read it: no stream opened, the site refused the stream with `REFUSED_STREAM`, or a GOAWAY named a last stream below it. A call that the site may have read is never sent again. The size cap, timeout, abort signal and error mapping of each call stay as they were.

Creates that start in the same turn on an h2 site go as `POST /api/v1/sandboxes/batch` calls of at most 50, from a microtask with no timer. 100 creates go as 2 calls of 50. A create alone goes as `POST /api/v1/sandboxes`, as before. Each create gets its own result and keeps its own request label, so a failure looks only for its own sandbox. If the site refuses a batch before it reads it (400, 404, 405, 413, 415 or 422), its creates go alone. A site without the batch route gets each later create alone.

A new client dials the production site at once, so its first call does not wait for a handshake. The dial holds no ref, sends no request, and drops its errors, so a client made offline still works. `prewarmSite: false` turns it off, and `prewarmSite: true` turns it on for another site. A site on this machine is never dialed ahead.
