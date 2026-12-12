---
"@computesdk/anchorbrowser": patch
---

Move the Anchor Browser adapter to `anchorbrowser` 1.0. Sessions, profiles and recordings behave as before. `extension.create` and `extension.delete` now upload and delete extensions through the SDK instead of throwing, and `extension.get` looks the extension up by id.

`extension.get` returns `null` only when Anchor answers not found, and rethrows every other error.

`anchorbrowser` 0.x retried failed requests (408, 409, 429, 5xx and connection errors) twice by default. `anchorbrowser` 1.0 does not retry, so these errors now reach the caller. Add your own retry around calls that need one.
