---
"@computesdk/sail": patch
---

Disable automatic sleep for newly created and checkpoint-restored Sail sandboxes so idle gaps do not introduce implicit wake-up latency. Explicit pause/resume and configured maximum lifetimes remain available.
