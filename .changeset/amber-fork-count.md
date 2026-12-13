---
'@computesdk/amber': patch
---

Ask the site in one call for the forks of one sandbox that start together and can go to its host in one `fork-batch`, such as restores of one snapshot: `POST /api/v1/sandboxes/{id}/fork` with `count`, up to 32 forks, with the same size, lease and user, and no labels of their caller. Their placements then come back together, so they reach the host as one batch, with no wait. A fork with labels, a name, `detachVolumes`, or no other fork like it asks alone, as before. The site places all of the forks or none. If it refuses the call before it places any (429 `limit_reached`, 503 `no_room`, 400 or 422), each fork asks alone, so that the forks that fit are still made. Any other failure, or no answer, is never sent again: the client deletes what the call placed under its label, and each fork fails. A site from before `count` answers with one fork: the client deletes it, and each fork asks alone from then on.
