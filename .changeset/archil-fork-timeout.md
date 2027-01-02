---
'@computesdk/archil': patch
---

Honor `timeout` when restoring an Archil snapshot. Apply it only to the new VM and clean up the fork if the timeout update fails.
