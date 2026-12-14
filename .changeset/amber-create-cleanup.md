---
'@computesdk/amber': patch
---

A create that starts alone asks the site as `POST /api/v1/sandboxes`. Creates that start together on a site that speaks HTTP/2 go as batches (amber-site-h2). When a create fails, the client deletes what the site placed under its request label. These cleanups ask the site at most 8 at a time. A cleanup after a failure with no answer that finds nothing looks once more 150 ms later. A create that the site refused before any placement, or that the client never sent, needs no cleanup.

The client no longer waits forever for a site answer that breaks after its head: the request fails, with no status. A site refusal whose body is not JSON keeps its status.
