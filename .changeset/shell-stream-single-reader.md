---
"computesdk": patch
---

Streaming `runCommand` on the shell process tier reads each piece of output once instead of twice, halving the commands sent to the provider for large output.
