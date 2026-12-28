---
"@computesdk/events": patch
---

Fix the pub/sub client crashing the host process with an unhandled `error` event (e.g. a refused connection with no `error` listener) instead of rejecting `connect()`, and make the HTTP client's timeout cover response body reads, not just headers, with timeouts surfaced as `EventsNetworkError`.
