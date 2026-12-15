---
"@computesdk/test-utils": patch
---

Add opt-in provider conformance controls to reuse one sandbox for the cheap tests and skip slow pause/snapshot lifecycle coverage. Daytona uses both in pull-request CI, reducing its live provider suite from dozens of serial sandbox creates to one per API generation while keeping full lifecycle coverage available in the manual Provider Test workflow.
