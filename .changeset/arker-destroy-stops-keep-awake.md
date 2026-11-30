---
"@computesdk/arker": patch
---

Destroying a sandbox right after its first command no longer sends the keep-awake hold's requests to the deleted VM, which Arker answered 404.
