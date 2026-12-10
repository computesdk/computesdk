---
"@computesdk/anchorbrowser": patch
---

Move the Anchor Browser adapter to `anchorbrowser` 1.0. Sessions, profiles and recordings behave as before. `extension.create` and `extension.delete` now upload and delete extensions through the SDK instead of throwing, and `extension.get` looks the extension up by id.
