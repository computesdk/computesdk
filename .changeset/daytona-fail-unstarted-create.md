---
"@computesdk/daytona": patch
---

`create` reports a provisioning failure when Daytona has not started a new sandbox by the end of the create wait, instead of returning a sandbox whose commands fail with `404 unknown sandbox`. Anonymous creates attempt cleanup; named or keyed requests never delete a sandbox they may have reused.
