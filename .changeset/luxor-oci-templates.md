---
"@computesdk/tenki": patch
---

Add support for importing OCI images as Luxor workspace templates and booting sandboxes from the resulting template ids or image refs. `filesystem.readdir` now works on images with BusyBox `find`, such as Alpine.
