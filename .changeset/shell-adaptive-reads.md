---
"computesdk": patch
"@computesdk/aws": patch
---

The shell process tier reads large output with far fewer commands: reads start at 16 KiB and grow to 128 KiB while the provider returns them whole, and go back to the last size that worked when a reply comes back cut off. A new optional provider field, `shellReadBytes`, fixes the size; `@computesdk/aws` (EC2) uses it to keep reads inside SSM's inline output.
