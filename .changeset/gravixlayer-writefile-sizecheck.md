---
"@computesdk/gravixlayer": patch
---

writeFile no longer serializes the entire content to measure it: the JSON-cap check computes the exact encoded size in a single pass that exits the moment the cap is exceeded, so large writes start moving bytes immediately instead of burning seconds of CPU first.
