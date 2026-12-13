---
'@computesdk/amber': patch
---

Send forks of one sandbox that start together, such as restores of one snapshot, to its host in one `fork-batch` call of up to 32 forks. The host pauses the source once and copies its disk for all of them in one step. A fork with a name, with `detachVolumes`, or with a ready timeout over 60 seconds still goes alone. If the host refuses the whole call, each fork goes alone with its own pass.
