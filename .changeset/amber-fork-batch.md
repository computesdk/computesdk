---
'@computesdk/amber': patch
---

Send forks of one sandbox that start together, such as restores of one snapshot, to its host in one `fork-batch` call of up to 32 forks. The host pauses the source once and copies its disk for all of them in one step. Only a source that this client made or forked, on a host that said `fork_batch: true` in that answer, gets a batch, and only on the same machine. A fork with a name, with `detachVolumes`, or with a ready timeout over 60 seconds still goes alone. If the host refuses the whole call before it spends a pass (413, 400 `usage`, or 503 with `started: false`), each fork goes alone with its own pass. Any other refusal fails each fork of the call. `fork()` now refuses a `readyTimeoutMs` that is not a whole number from 1 to 300000 before it asks the site.
