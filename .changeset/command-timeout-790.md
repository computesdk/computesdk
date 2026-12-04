---
"computesdk": patch
"@computesdk/cli": patch
---

Raise the hosted buffered command timeout to 790 seconds. Longer SDK requests automatically follow a tracked sandbox process, and timed CLI jobs have a sandbox-side deadline if the CLI disconnects.
