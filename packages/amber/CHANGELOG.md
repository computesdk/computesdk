# @computesdk/amber

## 1.0.10

### Patch Changes

- computesdk@4.1.37
- @computesdk/provider@2.1.43

## 1.0.9

### Patch Changes

- Updated dependencies [9ba7047]
  - computesdk@4.1.36
  - @computesdk/provider@2.1.42

## 1.0.8

### Patch Changes

- Updated dependencies [6bbe60d]
  - computesdk@4.1.35
  - @computesdk/provider@2.1.41

## 1.0.7

### Patch Changes

- de7bece: `copyIn` no longer hashes the whole file before it sends the request. It hashes each batch of frames from the bytes that went to the socket, right after they went, so the hash runs while the network carries the data. Each byte is hashed once, in order. A small file that goes in the request body is hashed from that body once the Door takes it. A caller that changes its buffer during the call cannot make the digest differ from the bytes sent. The End frame is still checked against the size and SHA-256 of the bytes sent, and a mismatch still fails with `Amber copy-in integrity check failed`.
- de7bece: `copyIn` and `copyOut` send their bytes packed with zstd to a host that takes it. The client packs only for a Door whose last answer to a create, a fork or a session said `copy_zstd: true`. A Door from before that never sees `compression`, and its copies go as before. The client needs zstd in `node:zlib`, which Node 22.15 and later has. On an older Node, copies go as they are.

  Each frame carries 1 to 65,535 bytes behind a mode byte: 0 for the bytes as they are, 1 for one zstd frame at level 1 with a 64 KiB window. When the packed slice is smaller, it goes packed. Empty frames have no mode byte. An upload that packs into one request body goes in it, so 100 KiB of text can go in a single request. A larger upload packs each slice as it sends it, and a download unpacks each frame as it comes. Random base64 goes as about 75% of its bytes.

  The digest of an upload covers the file's own bytes, not the packed ones. A download checks each packed frame: it must be one zstd frame with nothing after it, a window of at most 64 KiB, and 1 to 65,535 bytes inside. Node's decoder takes two frames, or bytes after a frame, so the client measures each frame from its header and its blocks. A frame that breaks a rule ends the copy with `protocol` and is not tried again. A Door that said `copy_zstd` can refuse `compression` after a rollback. If it does, the copy goes again at once as it is. The next copies to that Door also go as they are. If the Door also closes the connection, the copy goes again once, on a new session.

  A large upload uses up its connection, so the client binds a session for the next upload in the background. When an upload comes within 60 s of the last upload to the same sandbox, that background request asks the site for 4 session passes. The next uploads use the passes that are left. For 16 uploads in a row, the client asks the site 6 times, not 17. A site that gives one pass for `?sessions=4` gets one request for each pass, as before.

  When the Door answers `moved` on two sessions in a row, the call fails with `Amber sandbox moved while refreshing its session`. Before, it failed with an empty message.

- de7bece: A create that starts alone asks the site as `POST /api/v1/sandboxes`. Creates that start together on a site that speaks HTTP/2 go as batches (amber-site-h2). When a create fails, the client deletes what the site placed under its request label. These cleanups ask the site at most 8 at a time. A cleanup after a failure with no answer that finds nothing looks once more 150 ms later. A create that the site refused before any placement, or that the client never sent, needs no cleanup.

  The client no longer waits forever for a site answer that breaks after its head: the request fails, with no status. A site refusal whose body is not JSON keeps its status.

- de7bece: Reduce Door round trips for sandbox commands, writes, and snapshot deletion. Default to a single background session and suspend prewarming for large batches. Reuse TLS tickets and clean HTTP connections while checking the Door's signed certificate pins. Forward sandbox leases to the Door and accept a provisioned Linux username at provider or sandbox creation. Run commands as root with `user: 'root'`, in the provider config or in one create, or with `asRoot` on one native command. The sandbox keeps its person, and a background command cannot run as root. Send a command or copy whose frames fit in 64 KiB in the body of one request, so the Door connection and its session serve the next request. Fall back to a frame stream for larger copies and for Amber hosts from before this change.
- de7bece: Send forks of one sandbox that start together, such as restores of one snapshot, to its host in one `fork-batch` call of up to 32 forks. The host pauses the source once and copies its disk for all of them in one step. Only a source that this client made or forked, on a host that said `fork_batch: true` in that answer, gets a batch, and only on the same machine. A fork with a name, with `detachVolumes`, or with a ready timeout over 60 seconds still goes alone. If the host refuses the whole call before it spends a pass (413, 400 `usage`, or 503 with `started: false`), each fork goes alone with its own pass. Any other refusal fails each fork of the call. `fork()` now refuses a `readyTimeoutMs` that is not a whole number from 1 to 300000 before it asks the site.
- de7bece: Ask the site in one call for the forks of one sandbox that start together and can go to its host in one `fork-batch`, such as restores of one snapshot: `POST /api/v1/sandboxes/{id}/fork` with `count`, up to 32 forks, with the same size, lease and user, and no labels of their caller. Their placements then come back together, so they reach the host as one batch, with no wait. A fork with labels, a name, `detachVolumes`, or no other fork like it asks alone, as before. The site places all of the forks or none. If it refuses the call before it places any (429 `limit_reached`, 503 `no_room`, 400 or 422), each fork asks alone, so that the forks that fit are still made. Any other failure, or no answer, is never sent again: the client tries to delete what the call placed under its label, and each fork fails. A site from before `count` answers with one fork: the first fork uses it, and the others ask alone, then and from then on. `fork()` now refuses `labels` that are not an object, and a `ttlSeconds` that is not null or a whole number from 1 to 604800, before it asks the site.
- de7bece: `snapshot.delete` deletes a snapshot that the same client made or listed with no list request first. Any other id is still checked against the list of snapshots, so `snapshot.delete` never destroys a sandbox that is not a snapshot. The client forgets a snapshot when it destroys it, and when it closes.
- de7bece: Operations on one sandbox that need a session pass at the same time share one site request. With more than one waiting, the client asks `GET /api/v1/sandboxes/{id}?sessions=N` for a pass for each, and at least 4. It holds the passes beyond them for the next operations. A held pass is not spent after the expiry that the site gives, less 60 s for clock skew, or 240 s after it came when the site gives none. Operations in the foreground get passes before prewarms. A site that answers `?sessions=N` with one pass is from before it: from then on, each operation asks alone, as before. An operation that leaves the shared request, by its timeout or its signal, leaves the request to the others. A closed client asks the site for no pass, and the request that is out is aborted.

  Short operations of one sandbox, such as requests and streams that fit in one body, share at most 2 sessions at a time. When both are busy, the next operation waits for one to hand its connection over. After 250 ms it binds a session of its own, so a slow command never holds up a fast read. Uploads that do not fit in one body bind sessions of their own and run in parallel. An operation that binds its own session drops the sandbox's prewarm that still waits for a slot, so the prewarm asks the site for no extra pass.

- de7bece: Site calls go over HTTP/2 when the site chooses h2 by ALPN, as `sandbox.agent.cloud` does. All clients in a process share one TLS connection per site, which carries up to 100 calls at once. Another connection opens only when every connection is full, so 100 creates at once pay one TCP and TLS handshake, not 100. Calls that wait for a connection share one dial. Each connection asks for a 1 MiB stream window and a 4 MiB connection window, so many answers at once stall less on flow control than with the 64 KiB default. At most 8 connections open for one site: past that, a call waits for a free stream within its own timeout. A site that raises its stream limit wakes the waiting calls at once. When every connection allows no stream at all, a call waits 50 ms for the site to raise its limit, then closes the oldest such connection and dials a new one, at most twice. A call whose own time ran out closes no connection. An idle connection never keeps Node open, and it closes after 90 seconds. Each call sends the bare host as `:authority`, as HTTP/1.1 sends it in `Host`. A site that does not offer h2 gets its calls over HTTP/1.1, as before.

  A call goes once more, and only once, when the site cannot have read it: no stream opened, the site refused the stream with `REFUSED_STREAM` before any GOAWAY, or a GOAWAY named a last stream below it. A call that the site may have read is never sent again. An answer with no `:status`, or with a body short of its `content-length`, fails with no status. One deadline, fixed when the call starts, covers the encoding of its body, the wait for a connection, the stream, the one resend and the HTTP/1.1 fallback. A call whose deadline passed before it went out fails as never sent. On HTTP/1.1, the deadline also covers the wait for a socket and an answer that comes in slowly, and an aborted call clears its timer. The pool keeps at most 64 sites, and closes the one used least recently first. The size cap, abort signal and error mapping of each call stay as they were.

  Creates that start in the same turn on an h2 site go as `POST /api/v1/sandboxes/batch` calls of at most 50, from a microtask with no timer. 100 creates go as 2 calls of 50. A create alone goes as `POST /api/v1/sandboxes`, as before. Each create gets its own result and keeps its own request label, so a failure looks only for its own sandbox. Before any create takes its answer, the whole batch is checked: each status is between 100 and 599, and each placed create has a valid sandbox id of its own that carries that create's request label. If one check fails, every create of the batch fails with no status and looks for its own sandbox. If the site refuses a batch before it reads it (400, 404, 405, 413, 415 or 422), its creates go alone. A site without the batch route gets each later create alone. A create that waits for its turn, for a connection, or for an HTTP/1.1 socket when the client closes fails as never sent. This also holds for a create alone after the site refused the batch route. A create that went out before the close is not changed.

  A new client dials the production site at once, so the TLS handshake can overlap the work before its first call. The dial holds no ref, sends no request, and drops its errors, so a client made offline still works. `prewarmSite: false` turns it off, and `prewarmSite: true` turns it on for another site. A site on this machine is never dialed ahead.

- de7bece: Add volumes: `compute.volume.create`, `get`, `list`, and `delete`, and one volume mount when a sandbox is created, by volume handle, ID, or name. A volume holds 1 to 64 GiB, and 4 GiB when no size is given. `sandbox.destroy()` waits for the host to give the volume back, for up to 5 seconds, or less if the client timeout is shorter, so the next sandbox can usually mount the volume at once. If the host still holds the volume for a moment, or cannot take the volume yet, a create asks the site again for a new pass, within the create's timeout. A snapshot of a sandbox that holds a volume leaves the volume out.

## 1.0.6

### Patch Changes

- Updated dependencies [30b0f74]
  - computesdk@4.1.34
  - @computesdk/provider@2.1.40

## 1.0.5

### Patch Changes

- Updated dependencies [4319ef7]
  - computesdk@4.1.33
  - @computesdk/provider@2.1.39

## 1.0.4

### Patch Changes

- 9b4a6b4: Forward an optional `templateId` to Amber as its `template`, validated with the service's own rule for a template name (1 to 64 ASCII letters, digits, dashes and underscores, no dot), and refuse it on a fork, which keeps its parent's disk image. Raise the per-Door unproven dial concurrency to `24` and the per-host idle Door socket capacity to `128` for high-concurrency bursts.

## 1.0.3

### Patch Changes

- fc00233: Add validated non-root sandbox user (`person`) support with per-sandbox home resolution, explicit `pause()`, polling/zero-RTT `waitUntilPaused()`, and `resume()` controls, 1-RTT inline session binding on create and fork, non-blocking bounded Door teardown on `destroy()`, optional parent-directory creation on `copyIn`, and raise the default control-plane and Door request timeout from `30s` to `120s` for high-concurrency burst workloads.

## 1.0.2

### Patch Changes

- 923b3d0: Reduce burst create contention by reusing equivalent provider clients and staging session prewarming.

## 1.0.1

### Patch Changes

- f34970c: Add the Amber Level 0 provider with verified direct transport, commands, resumable native file copies, leases, snapshots, and fork support.
