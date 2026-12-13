---
'@computesdk/amber': patch
---

Operations on one sandbox that need a session pass at the same time share one site request. With more than one waiting, the client asks `GET /api/v1/sandboxes/{id}?sessions=N` for a pass for each, and at least 4. It holds the passes beyond them for the next operations. A held pass is not spent after the expiry that the site gives, less 60 s for clock skew, or 240 s after it came when the site gives none. Operations in the foreground get passes before prewarms. A site that answers `?sessions=N` with one pass is from before it: from then on, each operation asks alone, as before. An operation that leaves the shared request, by its timeout or its signal, leaves the request to the others. A closed client asks the site for no pass, and the request that is out is aborted.

Short operations of one sandbox, such as requests and streams that fit in one body, share at most 2 sessions at a time. When both are busy, the next operation waits for one to hand its connection over. After 250 ms it binds a session of its own, so a slow command never holds up a fast read. Uploads that do not fit in one body bind sessions of their own and run in parallel. An operation that binds its own session drops the sandbox's prewarm that still waits for a slot, so the prewarm asks the site for no extra pass.
