---
"@computesdk/uno": patch
---

fix(uno): honor `create({ timeout })`. The machine is now created with a hard lifetime and the platform deletes it when the timeout runs out; before, the option was ignored. This also works with `create({ snapshotId, timeout })`. A machine with a lifetime keeps running between commands. The declared maximum timeout is 30 days.
