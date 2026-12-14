---
'@computesdk/amber': patch
---

`snapshot.delete` deletes a snapshot that the same client made or listed with no list request first. Any other id is still checked against the list of snapshots, so `snapshot.delete` never destroys a sandbox that is not a snapshot. The client forgets a snapshot when it destroys it, and when it closes.
