---
'@computesdk/tensorlake': patch
---

Make `getById` verify that the sandbox exists and propagate transient failures instead of returning a bogus handle or `null`. `list` now reports API failures instead of returning an empty list.
