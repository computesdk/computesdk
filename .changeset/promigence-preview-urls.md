---
'@computesdk/promigence': patch
---

`getUrl()` now returns a Promigence preview URL for the port, minted with `ports.expose` (an unexpired URL already minted for the port is reused) instead of throwing. `protocol` replaces the URL's scheme. An account with previews switched off gets an `UnsupportedError` that says so.
