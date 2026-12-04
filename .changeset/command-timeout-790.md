---
"computesdk": patch
"@computesdk/cli": patch
---

Raise the hosted buffered command timeout to 790 seconds. Longer SDK requests automatically follow a tracked sandbox process, and timed CLI jobs have a sandbox-side deadline if the CLI disconnects. On images that can't run tracked processes (bare Alpine without Node.js), long SDK commands warn and run once with a 790-second timeout. A long SDK command whose job can no longer be followed is killed instead of left running.
