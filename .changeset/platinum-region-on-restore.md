---
'@computesdk/platinum': patch
---

A sandbox from a snapshot accepts `region` when it names the region the snapshot is in, so a config that pins every create to a region (`sandboxOptions: { region }`) also restores its snapshots. A region other than the snapshot's is refused before anything is created.
