# Flue sandbox adapter for ComputeSDK

A [Flue](https://flueframework.com) sandbox adapter backed by a ComputeSDK instance. An agent that uses it gets
whatever the ComputeSDK router gives a create: the org's routing, failover from a provider that is down or hanging,
and load spread across providers. The agent never names a provider, and behaves the same on whichever one it lands on.

| File | What it is |
| --- | --- |
| `src/sandboxes/computesdk.ts` | The adapter for Flue 2.x (`SandboxDriver`). The source of truth. |
| `blueprint/sandbox--computesdk.md` | The `flue add computesdk` guide, embedding the adapter verbatim. For upstreaming to [withastro/flue](https://github.com/withastro/flue/tree/main/blueprints). Generated. |
| `src/flue-0.5/computesdk.ts` | The same driver for Flue 0.5 (`@flue/sdk/sandbox`), a drop-in for a `.flue/connectors/daytona.ts`. Generated. |
| `src/e2e.ts` | Drives every operation and failure mode below against a real sandbox and writes a JSON report. |
| `reports/` | Reports from the runs listed under "Verified on". |

Edit only `src/sandboxes/computesdk.ts`; `pnpm generate` rewrites the other two (`pnpm typecheck` runs it first).

## Run the end-to-end check

The example sits outside the pnpm workspace with its own lockfile, against the published `computesdk`: Flue's
dependency tree would otherwise re-resolve shared provider peers across the whole workspace.

```bash
pnpm install --ignore-workspace
COMPUTE_API_KEY=... pnpm e2e              # or rely on a stored `compute login`; the router picks the provider
E2E_PROVIDER=sail pnpm e2e                # pin one provider to reproduce a provider-specific failure
LONG_EXEC_SECONDS=320 pnpm e2e            # also prove an exec longer than one request (about 5.5 minutes)
pnpm e2e:flue05                           # the same checks through the Flue 0.5 connector
E2E_REPORT=reports/x.json pnpm e2e        # where the report goes (default e2e-report.json)
```

Each run creates one sandbox, runs the checks, destroys it, and writes a report with each check's result and timing
and the provider the router picked. It exits non-zero when any check fails.

## Verified on

With the Flue 2.x adapter, all checks pass on Superserve, Sail, Isorun, E2B, Modal and Blaxel, and the long-exec checks
pass on Superserve (a 320 s command, and a 285 s caller timeout returning exit 124). The Flue 0.5 connector passes all
checks on Modal. Buddy passes everything except separate stderr on
a single-request `exec`: Buddy's own command API returns stderr merged into stdout. Background-process `exec`, the
default for agents, keeps them separate there too.

## How the driver maps Flue's contract

| Flue operation | ComputeSDK call |
| --- | --- |
| `exec` with `timeoutMs` ≤ 280 s | `instance.runCommand` (one request) |
| `exec` without a timeout, or longer | `instance.startProcess` + `wait` (no request-length cap) |
| `readFile` | `filesystem.readFile`; through the shell when that can't read a regular file |
| `readFileBuffer` | base64 byte ranges through `exec`, sized to the provider's output cap |
| `writeFile` (text ≤ 3 MB) | `filesystem.writeFile` |
| `writeFile` (binary or larger) | base64 chunks through `filesystem.writeFile`, decoded in the box |
| `stat`, `exists`, `mkdir`, `rm` | `stat`, `test`, `mkdir`, `rm` through `exec` |
| `readdir` | `filesystem.readdir`; `ls -A1` when that fails on a real directory |

Every call races a liveness probe (`instance.getInfo()` every 5 s), and a failed call is checked against it, so a
sandbox that is destroyed or expires mid-call rejects with `SandboxDiedError`.

## Failure modes

Written down before the code; each is handled by the adapter and checked by `src/e2e.ts`. The last five were found by
running the check across providers.

1. **A command runs longer than one platform request (290 s).** A plain `runCommand` would be killed. Commands with
   no timeout, or a timeout over 280 s, run as a background process, then `wait`.
2. **A caller's timeout over 280 s.** The process is killed at the deadline and `exec` returns exit code 124, like
   `timeout(1)`.
3. **The instance keeps no shell state between commands**, so the process tier can't run. `exec` falls back to one
   `runCommand` and inherits that provider's request limit.
4. **The sandbox dies while a call is in flight.** The probe rejects the call with `SandboxDiedError` instead of
   letting it wait out its request.
5. **The liveness probe itself errors** (a 5xx, a network blip). That is an answer, not death; polling continues.
6. **Binary content is mangled** by a text path. Binary reads and writes go through base64.
7. **A file larger than one files-API request (about 4 MB).** Writes and binary reads are chunked.
8. **Paths with spaces, quotes, or a leading dash** break a shell command. Every path is single-quoted, after `--`.
9. **`exists` swallows sandbox death** as "missing". It doesn't.
10. **stdout and stderr merge.** They stay separate wherever the provider separates them.
11. **A symlink reports as its target.** `stat` reads the link itself.
12. **`rm` of a missing path with `force`** fails. It succeeds, as `rm -f` does.
13. **An aborted `exec` leaves the process running.** The adapter kills the background process.
14. **A chunked write fails partway** and leaves the target empty or partial. Chunks are assembled into a staging file
    beside the target, which is copied in (`cat >`, so a symlink is written through and the mode kept) only once
    every chunk has landed.
15. **Providers cap one command's output, and cut it differently** — Sail keeps the last 1 MiB, Buddy the first
    ~100 KB. A short base64 reply is never trusted: it is dropped, the chunk shrinks to fit, and the range is read again.
16. **A provider's files API can't write to `/tmp`** (E2B: permission denied). Upload chunks are staged beside the
    target file instead.
17. **A provider's directory listing answers a file's path** (Isorun's `ls -la`), so the platform's files API reports
    every file as a directory. `readFile` reads a regular file through the shell when the files API refuses it.
18. **A destroy fails a call a moment before the platform records the instance gone.** An infrastructure-shaped
    failure gets up to three probes, a second apart, before it is reported as an ordinary error.
19. **The probe is slow while a large upload is in flight** (over 10 s on E2B). A false death kills a healthy run, so
    the silence bound is 30 s; a control plane that is truly gone fails the in-flight call anyway.

## Known limits

- **Death on the provider's side.** `GET /v1/sandboxes/:id` reports the platform's record, not a live check, so a
  sandbox that dies inside the provider (OOM, provider outage) shows as running. The in-flight call then fails on
  its own, as an ordinary error rather than `SandboxDiedError`.
- **Binary reads on providers with small output caps are slow**: about 100 s for 6 MB on Buddy, against 30–55 s
  elsewhere. Text reads use the files API and are unaffected.
