<a href="https://www.computesdk.com/">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://www.computesdk.com/share/computesdk-logo-dark.svg">
    <img src="https://www.computesdk.com/share/computesdk-logo-light.svg" alt="ComputeSDK" width="240">
  </picture>
</a>

# ComputeSDK CLI

Run agent code and GitHub workflows from your terminal. With [Sandbox Router](https://www.computesdk.com/sandbox-router), create sandboxes, sync projects, and run commands across providers. With [ComputeSDK Actions](https://www.computesdk.com/actions), dispatch supported GitHub workflows, follow logs, and rerun jobs.

[CLI quickstart](https://docs.computesdk.com/interfaces/quick-start) · [Project sync](https://docs.computesdk.com/cli/project-sync) · [Actions docs](https://docs.computesdk.com/platform/actions)

## Install

```bash
npm i -g @computesdk/cli        # or: pnpm dlx @computesdk/cli <cmd>
```

For other installation methods, see [installation](https://docs.computesdk.com/start-here/installation). Check `compute --version` and update before using newer commands (`compute init` needs 2.9.0 or later).

## Set up your agents

```bash
compute init                  # sign in, add the ComputeSDK MCP server to Claude Code, Codex, Cursor and Factory Droid, install the skills
compute init --dry-run        # show the plan; change nothing
compute init --yes --json     # for agents: never prompts; a pending sign-in comes back as a URL and code
```

`--client`, `--scope user|project`, `--auth oauth|api-key` and `--no-login` / `--no-mcp` / `--no-skills` narrow it. See the [CLI reference](https://github.com/computesdk/computesdk/blob/main/docs/platform/cli.md#compute-init).

## First sandbox

```bash
compute sandboxes route         # preview placement and price without creating
compute new --dry-run           # run every create check and print the plan; creates nothing
compute new                     # sign in if needed, create and select a sandbox
compute exec echo hello         # run on the selected sandbox
compute list                    # see your sandboxes
compute destroy                 # destroy the selected sandbox and stop billing
compute run echo hello          # or create, run, and clean up in one command
compute -v                      # print the CLI version (--version also works)
```

Common sandbox commands are available directly under `compute`: `list`, `get`,
`use`, `exec`, `run`, `serve`, `spawn`, `ps`, `logs`, `kill`, `wait`, `cp`, `url`, and `destroy`.
`compute sandboxes`, `compute instances` and `compute sbx` are the same command
group; advanced settings, costs and snapshots live there (`compute sandboxes settings`, …).

Creation selects a sandbox for the current repository/directory and organization.
An explicit ID wins over `COMPUTE_INSTANCE`, which wins over the stored selection.
Use `compute use <id>` to change the selection, or `compute new --no-use` to leave
it alone. A new sandbox bills until its timeout or destruction; `compute run`
cleans up after its command finishes (unless you use `--keep` or `--detach`).

## Create a batch together

```bash
compute new --count 32 --spares 4 --size small       # 32 sandboxes, returned once all are ready
compute new --count 256 --deadline 3m -q > ids.txt   # replace slow creates until 3m; print the IDs
compute sandboxes group <groupId>                    # the group: state, counts, ready sandboxes
compute sandboxes group <groupId> --release          # destroy every sandbox in the group
```

`--count N` creates a sandbox group: N sandboxes placed together through your
router, returned once all are ready, so a batch starts at the same moment.
`--spares` starts extras and keeps the first N ready. `--ready-timeout` (default
60s) is how long one may take; with `--deadline`, a slow or failed create is
replaced until then, and the group keeps what's ready. It exits 1 when none is
ready and prints why. A group can't sync a project or `--dry-run`.

## Dry-run a create

```bash
compute new e2b --size large --dry-run          # where it would land and what it costs
compute sandboxes create --managed --dry-run --json
```

`--dry-run` on `compute new` and `compute instances create` sends the same
create request with `dryRun: true`. The platform runs every create check
(credit hold, spend limits, router walk) and creates nothing.
The CLI prints where the sandbox would land (provider, managed/BYOK, size),
the rate, the estimated cost, the credit hold against your balance, each
router walk entry with its verdict (`places`, `fallback`, `skipped`) and reason,
cooling providers, warm-pool eligibility, and whether an idempotency key would
replay an existing sandbox. Under the `auto` and `cheapest` strategies each
create picks a managed account by weight, so the walk shows the ranking and a
`Spread` line gives each managed account's chance of being tried first and its rate
(`compute quote` prints it too). `--json` prints the plan object. The command exits 1
when the plan cannot place (`ok: false`, with a `reason` code such as
`insufficient_credits` or `no_provider_configured`). Invalid input and API errors fail
as they would on a real create. `--dry-run` cannot combine with `--quiet`.
If the server does not support dry runs yet and creates a real sandbox, the CLI
destroys it, reports `dry_run_unsupported`, and exits 1.
## Bring your project

Keep the provider first, then add a local directory:

```bash
compute new e2b .             # create on e2b and sync this directory into /app
compute new daytona ./my-app
compute new .                # let your configured router choose
compute exec --cwd /app npm test
```

An optional project path must be last and use explicit path syntax (`.`,
`./my-app`, `../my-app`, or an absolute path). Bare words keep meaning provider
names. The project contents go directly into `/app`, without a wrapper folder.
The sandbox becomes selected after sync succeeds (`--no-use` opts out). A failed
initial sync attempts teardown and leaves the previous selection intact; any
unconfirmed cleanup reports the sandbox ID for recovery.

## Sync directories

```bash
compute sync . :/app                         # local → selected sandbox
compute sync :/app ./results                 # selected sandbox → local
compute sync <sandbox-a>:/app <sandbox-b>:/app # sandbox → sandbox
compute sync . :/app --dry-run               # inspect changes
compute sync . :/app --delete                # remove destination-only entries
compute sync . :/app --watch                 # repeat until Ctrl-C
```

Each invocation syncs directory contents in one direction. New and changed
files are compared by content and permissions; unchanged files are left alone.
Local uploads respect nested `.gitignore` files, including repository ancestor
rules. `.git` data is always excluded. Destination-only files stay unless
`--delete` is explicit; ignored source paths stay protected from deletion.
Binary files, executable permissions, and relative symlinks within the project
are supported. Source hardlinks are copied as separate files.
File/directory type conflicts and overwriting hard-linked destination files
require manual resolution.

`--dry-run` changes no destination files. `--watch` polls every two seconds and
finishes its current pass before stopping on Ctrl-C; it cannot combine with
`--dry-run`. `--json` returns one result with `dryRun`, `copied`, and `deleted`;
watch mode emits a JSON line for each nonempty pass.

Sync reuses the platform OCI checkpoint engine for scanning, diffing, capture,
and integrity-checked restore. Sandbox endpoints require Node.js and the platform
transfer API. Only the OCI layers needed for planned writes travel through the
CLI; a changed file can require its whole top-level directory layer. Sandbox-to-
sandbox transfers relay through the CLI. Filesystem roots, overlapping directories
on the same sandbox, symlink traversal, and links outside the project are refused.
Avoid concurrent edits at the destination while a sync runs.

## Login

```bash
compute login                   # browser sign-in
compute login --no-browser      # print the URL and code for manual sign-in
compute logout                  # clear stored credentials
compute --login / --logout      # same, as flags
```

Login opens your browser and saves your session locally. Access tokens refresh
automatically. The CLI also prints a URL and code for manual sign-in. Press
Ctrl-C to cancel; denied or expired codes produce an actionable error.

Interactive `compute new`, `compute instances create`, and `compute run` start
login only when there are no stored credentials or explicit API keys. After
approval they continue the original command once, with its original options.
`--no-browser` prints the link without opening it. In CI, without a terminal,
or with `--json`/`--quiet`, missing credentials fail promptly; run `compute login`
separately or set `COMPUTE_API_KEY`. Existing expired sessions and invalid keys
are reported rather than silently replaced with another identity.

Pending sign-ins are saved privately on this machine and reused until approval,
denial, or expiry. Restart `compute login` after an interruption to resume;
`compute login --new` requests a fresh code. Logout clears pending sign-ins too.
For scripts and agents, `compute login --json` returns only the verification URL,
public code, and expiry immediately; `compute login --wait --json` resumes polling
and saves the session without opening a browser. Normal login still opens the
browser and waits for approval.

## Status and jobs

```bash
compute status                 # auth, effective org, credits, selected sandbox, routing
compute status --json          # structured diagnostics, including partial failures
compute status --check         # exit 1 unless authenticated and routing is ready
compute exec --detach "npm run dev"
compute logs <job-id>
compute wait <job-id>           # wait and return the process exit code
compute kill <job-id>           # SIGTERM; override with --signal SIGKILL
```

Status checks the default sandbox route without creating a sandbox; no selected
sandbox is required. It accepts the usual `--org`, `--api-key`, and `--base-url`.
Job commands also accept an explicit sandbox ID before the job ID.

`compute run` ends with an stderr summary of exit code, elapsed time, provider,
and confirmed cleanup or retention. Cost appears only when teardown returns a
settled amount. `run --json` emits stdout/stderr JSON Lines followed by a summary
with `sandboxId`, `jobId`, `exitCode`, `elapsedSeconds`, `provider`, `deleted`,
`kept`, and optional `costUsd`. `run --detach --json` returns a detached job record.

## Commands

```
compute init                    # set up your agents: sign in, MCP server, skills
compute login / logout          # OAuth device sign-in (--json for agents)
compute status [--check]        # auth, org, credits, selected sandbox, routing readiness
compute new / run / exec / destroy   # create, run in, and destroy sandboxes (everyday shortcuts)
compute sandboxes …             # Sandboxes: create, route, files, processes, URLs, settings, snapshots (alias: instances, sbx)
compute templates …             # sandbox templates: list, get, create, build, update, delete
compute sync                    # sync a local project into the selected sandbox
compute agents …                # agents on sandboxes: create, prompt, replies, pause/resume, destroy (alias: ag)
compute tasks …                 # coding tasks: an agent works a GitHub repo on its own sandbox (one, or a fleet of 50)
compute actions …               # Actions API — repos, workflows, dispatch, runs, schedule, logs, vault (see below)
compute credits [ledger | topup <usd>]   # prepaid credit for managed accounts
compute providers               # SDK provider credentials in this environment
compute byok …                  # the org's BYOK provider keys and custom rates (see below)
compute org list                # your organizations (* = active)
compute org use <slug>          # switch the stored login's active org
compute org current / whoami    # current user + active org (an API key: its org)
compute org members|invitations|invite|member|leave   # members and invitations (see below)
compute invitations …           # your own invitations: show, accept, decline
```

All platform commands accept `--api-key` / `COMPUTE_API_KEY` and fall back to
the stored OAuth credentials. `COMPUTE_PLATFORM_URL` sets the platform URL.

The active org comes from the stored login (`compute org use` changes it —
it's per user, so every CLI on every machine sees the switch). For a one-off
override, pass `--org <slug>` (on the root command or any `sandboxes` /
`actions` subcommand) or set `COMPUTE_ORG`; it sends `X-Org-Slug`
on the request. Precedence: `--org` > `COMPUTE_ORG` > the stored login's org.
The platform ignores the header for org API keys.

For `compute exec` and `compute spawn`, everything after
the command's first word goes to the sandbox untouched — flags like `uname
-a` or `node -e` are not CLI options. Pass CLI options (`--json`,
`--timeout`/`--timeout-ms`, `--stream`, `--detach`, `--cwd`, `-e/--env`, `--stdin`, `--org`) before the command;
a bare `--` before the command is optional but supported.

```bash
compute exec <id> uname -a
compute spawn <id> --cwd /app -e NODE_ENV=production npm run dev
```

### Executing commands

```bash
compute exec "npm test"                            # one argument: shell command
compute exec node -v                               # multiple arguments: preserve argv
compute exec "echo hello && echo world"            # shell operators run remotely
compute exec --cwd /app --timeout 120 npm test
compute exec --stream "npm run build"              # follow output while it runs
compute exec --timeout 0 "long-running-command"    # no command time limit
compute exec --detach "npm run dev"                # return a background job ID
compute logs <sandbox-id> <job-id> --follow          # follow a detached job
```

Omit the sandbox ID to use the current selection, or place an explicit ID after
`exec`. A single command argument is interpreted by the remote shell; two or
more arguments are individually quoted, preserving spaces, quotes and shell
metacharacters literally. Use `bash -lc '...'` when you want an explicit shell.
The same command interpretation applies to `spawn`, which remains available.

`--timeout` accepts seconds; `--timeout-ms` remains compatible. Use one spelling
per invocation. Without either flag, the existing platform command timeout
applies. A zero timeout removes the command time limit; the sandbox's own
lifetime still applies. Limits longer than the buffered endpoint's 290-second
maximum automatically use the process path and follow output, as does zero.

`--stream` follows a tracked process and prints new stdout/stderr incrementally.
The remote exit code becomes the CLI exit code. A streamed command that exceeds
its time limit is killed and exits 124; Ctrl-C signals the process and exits 130.
With `--json`, streamed output is JSON Lines with `stdout`, `stderr` and `exit`
events. Buffered execution keeps its existing single JSON result.

`--detach` returns immediately with a job ID (or process metadata with `--json`).
It cannot be combined with `--stream` or a command timeout: the CLI must remain
connected to enforce those limits. Existing `logs`, `ps`, and
`compute instances kill <sandbox-id> <job-id>` manage the background job. If
following output fails, the CLI reports the job ID for recovery without
starting the command again.

## compute actions runs

`compute actions runs` lists the newest 100 runs across every repo, or one
repo with `compute actions runs <owner/repo>`. Archived and reliability runs
are hidden unless asked for. The filters map onto the
`/api/v1/actions/runs` query and work on every view below:

| Flag | Query |
|---|---|
| `--status <s...>` | `status` (passed, failed, running, cancelled, none) |
| `--branch <b...>` | `branch` |
| `--event <e...>` | `event` (push, pull_request, schedule, workflow_dispatch) |
| `--workflow <path\|name...>` | `workflow`; names and file names (`ci.yml`) resolve to paths through the workflow catalog |
| `--search <text>` | `q` (title, ref, SHA prefix, workflow, `#run` or `#PR` number) |
| `--archived` | `archived=only` |
| `--reliability` | `reliability=1` |

```bash
compute actions runs --event pull_request --archived --json
compute actions runs days --status failed                 # 2026-09-21  3 runs, newest day first
compute actions runs --day 2026-09-21 --time-zone UTC     # one page; prints the --cursor for the next
compute actions runs --day 2026-09-21 --all --json        # every page: {runs, nextCursor: null}
compute actions runs archive <run-id> <run-id> -y         # owner/admin; all or nothing
compute actions runs unarchive <run-id> -y
```

`--json` prints the run array, `{runs, nextCursor}` with `--day`, `{days}`
for `runs days`, and `{archived, archivedAt}` for archive and unarchive.
Archive and unarchive ask for confirmation on a terminal; elsewhere they need
`-y` and exit 1 without it. When an id is unknown or another org's, nothing
changes and the command prints the ids it could not find and exits 1.

## compute actions workflows

`compute actions workflows` lists the workflows that can run now, across every
repo or one (`compute actions workflows <owner/repo>`), with each one's
controls and latest run:

```
● enabled  acme/widgets  .github/workflows/ci.yml (CI)  order: inherits  snapshots: dynamic  last: passed 3h ago
○ disabled (user)  acme/widgets  .github/workflows/nightly.yml (Nightly)  order: vercel  snapshots: 3  last: never
○ repo disabled  acme/legacy  .github/workflows/build.yml (Build)  order: inherits  snapshots: dynamic  last: never
```

`--all` adds the workflows that cannot run now (user-disabled, or on a
disabled repo). `--ref <ref>` (with a repo) also lists the workflow files only
that branch or tag has, with their inputs (`target* (required)`,
`suite default=dax`); `compute actions dispatch <repo> --workflow <path> --ref <ref>`
dispatches one of those by path when the catalog has no match.

```bash
compute actions workflows acme/widgets --all --json                    # {workflows}
compute actions workflows local/fixture --ref feature-ref --json       # {workflows, refOnly}
compute actions workflows disable acme/widgets ci.yml -y               # owner/admin
compute actions workflows enable acme/widgets "Nightly" -y
compute actions workflows set acme/widgets ci.yml --order modal,vercel --snapshot-cap 3 -y
compute actions workflows set acme/widgets ci.yml --inherit-order --dynamic-snapshots -y
```

`<workflow>` is a path, name, file name or id, matched against every
workflow of the repo (disabled ones included). `--inherit-order` makes the
workflow follow the org order and `--dynamic-snapshots` puts it back on the
dynamic snapshot pool; `--snapshot-cap 0` turns snapshots off. `--json` prints
the `PATCH /api/v1/actions/workflows` result (`repoFullName, path, enabled,
userDisabledAt, providerOrder, snapshotCap`). Enable, disable and set ask for
confirmation on a terminal; elsewhere they need `-y` and exit 1 without it.

## compute actions repos

`compute actions repos` lists the org's repositories with their run counts,
latest run and poll state (from `GET /api/v1/actions/repos`):

```
enabled  computesdk/computesdk  github-app · main · 3 workflows · 12 runs · last passed 3h ago · next poll in 2m
enabled  local/fixture  token · main · 1 workflow · 0 runs · not polled yet · fork PRs on
disabled  acme/legacy  github-app · main · no workflows yet · 4 runs · last failed 9d ago
```

```bash
compute actions repos --json                                     # {repos}, the v1 body
compute actions branches computesdk/computesdk --search 482      # refs containing "482"
compute actions branches computesdk/computesdk --archived --json # {repo, defaultBranch, branches}; counts archived runs
compute actions repos poll local/fixture -y                      # owner/admin; at most every 30 s
compute actions repos set computesdk/ref-heavy --fork-prs refuse -y   # or allow; owner/admin
```

`compute actions branches <repo>` lists the watched branches and open pull
requests, then the refs that only have run history, each with its run count
and latest run. `repos poll` fetches the repo's refs now and starts the runs
new commits call for; the platform allows one poll every 30 seconds per repo
(shared with the dashboard's "Poll now"), so a second poll inside that window
exits 1 with `retry after <time>`. A poll that ran but failed against the
remote prints the error and exits 1. `repos set --fork-prs allow|refuse`
decides whether pull requests from forks run CI (isolated: no org secrets, no
GitHub token); private repositories refuse them. `--repo-id` picks one row when
two installations grant the same name. `--json` prints the v1 body: the poll
result `{fullName, repoId, polled, error, createdRunIds, repo}` and the
`PATCH /api/v1/actions/repos` result for `set`. Poll and set ask for
confirmation on a terminal; elsewhere they need `-y` and exit 1 without it.

## Actions schedule

```bash
compute actions schedule                         # now through seven days later, local timezone
compute actions schedule --repo acme/widgets --tz America/Chicago
compute actions schedule --reliability            # only reliability runs and scheduled fires
compute actions schedule --from 2026-11-01T00:00:00Z --to 2026-11-08T00:00:00Z \
  --workflow .github/workflows/ci.yml --workflow .github/workflows/nightly.yml
compute actions schedule --event push --status failed --limit 50 --json
```

Reads `GET /api/v1/actions/schedule`. `--from` is inclusive and `--to` exclusive;
the maximum window is 45 days. If `--to` is omitted it is seven days after
`--from` (or now). `--tz` is an IANA zone, defaults to the local zone, and controls
display times and API day buckets. Invalid zones fall back to UTC on the API.

Human output lists upcoming fires with their workflow, repository and cron
description, then past runs with event and status. Upcoming previews contain at
most 100 fires per schedule; `+N more` reports the remainder in the window.
Reliability activity is hidden by default. `--reliability` shows only reliability
runs and workflows, matching the dashboard toggle; pagination hints retain it.
Incomplete counts produce a warning to choose a smaller window.

`--repo` takes `owner/repo`; `--workflow` takes file paths, not display names, and
is repeatable. `--event` and `--status` accept multiple values. Status filters
are conclusions (`passed`, `failed`, `running`, `cancelled`, `none`) and exclude
upcoming fires. `--limit` pages actual runs (default 100, maximum 500).
When another page exists, copy the printed `--cursor` command: it preserves the
resolved window, timezone and filters, including a leading `compute --org <slug>`
override (a command-local `--org` takes precedence). Credentials are never printed; reuse the
same API-key environment or supply the same `--api-key` separately.

`--json` returns the complete API response, including `days`, `runs`, `upcoming`,
`nextCursor`, and truncation/count flags, without human headings or hints.

## Agents and coding tasks

An agent is a persistent sandbox running an agent harness (Claude Code,
OpenCode, Pi, Hermes, OpenClaw, …) that you keep talking to, over
`/api/v1/agents`. Its id is its sandbox id, so `compute sandboxes …` reaches
the same box. Agents are private to you unless created with
`--visibility team|org`, and bill until destroyed (or `--timeout`).

```sh
ID=$(compute agents create pi --name fixer --prompt "Read the repo and summarize it" --repo acme/app --wait --json | jq -r .agent.sandboxId)
compute agents replies $ID --wait                 # hold until the first turn ends, print its reply
compute agents prompt $ID "Now fix the failing test" --wait   # a follow-up continues the session; --new starts another
compute agents list                               # yours, your teams', the org's
compute agents pause $ID && compute agents resume $ID
compute agents destroy $ID -y
compute agents model-sources                      # subscriptions and gateways: --subscription claude|chatgpt, --gateway <id> --model <id>
```

`prompt --wait` and `replies --wait` exit 1 unless the turn ends `done` (failed,
interrupted, or still running at `--wait-timeout`, default 30m). One turn runs at a time: a
prompt sent while one runs is refused (409).

Any sandbox created with a harness module (`claudecode`, `opencode`, `pi`,
`codex`) takes prompts the same way, and `fleet` creates up to 50 of them from
one create body:

```sh
compute sandboxes fleet --count 10 --module pi --size small --prompt "Review one file each" --json
compute sandboxes fleet --count 3 --module codex --prompts-file prompts.json --idempotency-key nightly-1
compute sandboxes prompt <sandboxId> "Keep going" --wait
compute sandboxes replies <sandboxId> --limit 3
```

A coding task runs a coding agent (claude, opencode, codex, antigravity, pi)
on its own sandbox against a repository the org's ComputeSDK GitHub App is on,
and reports back a reply, files or a pull request, over `/api/v1/tasks`:

```sh
compute tasks start --repo acme/app --brief "Fix the flaky login test" --deliver pr --wait
compute tasks start --repo acme/app --fleet nightly --tasks-file tasks.json   # up to 50; each item over the flags
compute tasks list --fleet nightly --state needs_input
compute tasks answer <taskId> "Use the staging database"    # state needs_input
compute tasks revise <taskId> "Rename the helper"           # state pr_open
compute tasks files <taskId> -o out.tar.gz
compute tasks cancel <taskId> -y
```

Every command takes `--json`. The older managed-agents commands (`compute
agents run|session|send|events|stop|sessions|update`) and their
`/api/v1/agent-sessions` API are gone: create an agent and prompt it instead.

## compute instances list

`compute instances list` (`GET /api/v1/sandboxes`) takes the filters and the
sort of the dashboard's sandboxes table:

```bash
compute instances list --customer-only --status active      # what the dashboard lists as running
compute instances list --search e2b                         # label, id, provider, provider sandbox id or product
compute instances list --sort cost --direction desc --limit 20
compute instances list --sort name --cursor <nextCursor>    # next page: repeat --sort/--direction
```

`--status` is `active` (every status but `destroyed`), `creating`, `running`
or `destroyed`. `--customer-only` leaves out idle platform sandboxes (warm
pool, CI sync, snapshot builds); sandboxes running an Actions job stay.
`--sort` is `created` (default, newest first), `name`, `cost` or `runtime`;
`--direction` defaults to `asc` for `name` and `desc` for the others. A page
ends with `nextCursor`; pass it to `--cursor` with the same `--sort` and
`--direction` (the server refuses a cursor from another sort).

## Sandbox lifetimes

Providers differ in how long they keep a sandbox running. `--min-lifetime`
places a sandbox only on providers that declare they keep one running at least
that long (or have no limit). A provider that doesn't declare its limit is
skipped. Without `--timeout-ms`, it also becomes the sandbox's timeout.
Durations need a unit: `ms`, `s`, `m`, `h` or `d`.

```bash
compute instances route --min-lifetime 72h     # where a 72-hour sandbox would land
compute instances create --min-lifetime 72h    # also on run and new
compute instances extend --for 2h              # keep the selected instance alive 2 more hours from now
compute instances extend <id> --to 6h          # 6 hours of running time in total
```

`extend` (`POST /api/v1/sandboxes/{id}/extend`) takes exactly one of `--for` or
`--to`. `--to` sets the total running time, so repeating it never adds time
twice, and a value at or below the current lifetime changes nothing. Paused
time never counts toward it (see [Pause and resume](#pause-and-resume)).
`--for` reads the instance and asks for the time it has run plus the
duration. A managed-account instance reserves credit for the added time; the
output shows how much. The platform refuses an extend the provider can't do
(`extend_unsupported`) or one past the provider's maximum
(`extend_exceeds_provider_limit`).

## Pause and resume

A provider with native pause can stop a sandbox and bring it back later. While
it is paused no compute is billed and its timeout stops, so it resumes with the
running time it had left. A managed-account sandbox pays for its disk while
paused ($0.0002 per GiB-hour unless the provider's managed rate says
otherwise); own-key sandboxes are billed by their provider. A sandbox paused for
7 days is destroyed.

```bash
compute instances route --pause memory        # where a pausable sandbox would land
compute instances create --pause memory       # only providers whose pause keeps running processes (also run, new)
compute instances create --pause files        # any native pause: the filesystem survives
compute instances pause [id]                  # POST /api/v1/sandboxes/{id}/pause
compute instances resume [id]                 # POST /api/v1/sandboxes/{id}/resume
compute instances list --status paused
```

`pause` reserves credit for the 7-day keep window on a managed account (402
when the balance is short) and prints the reserve; `resume` charges the time
actually paused and prints it. Both are idempotent. A paused instance refuses
commands, files and ports (`sandbox_paused`) until it is resumed; destroy still
works. The platform refuses a pause the provider can't do (`pause_unsupported`),
and a resume when the account is at its concurrency limit
(`concurrency_limit_reached`). `get` shows `paused since` and the time and
storage of earlier pauses.

## compute instances costs and settings

`compute instances` (aliases `sandboxes`, `sbx`) also reads and sets the org's
sandbox spend and routing policy. Each command takes `--org`, `--api-key`,
`--base-url`, `--allow-untrusted-host` and `--json` (the v1 body).

```bash
compute instances costs                      # spend: running, settled, per provider
compute instances costs --customer-only      # without idle platform sandboxes (warm pool, CI sync, snapshot builds)
compute instances settings set --warm-pool blaxel=1
compute instances settings set --warm-pool blaxel=0
```

Routing (`GET/PATCH /api/v1/sandboxes/routing`; the same flags on `compute actions settings set`):

```bash
compute instances settings set --routing daytona,e2b:us-east --weights daytona=70,e2b:us-east=30 --fallback-strategy auto
compute instances settings set --routing cheapest              # the custom order and split stay saved
compute instances settings set --byok-only                     # org-wide: never use managed accounts
compute instances settings set --byok-provider e2b=fallback --byok-provider daytona=only
compute instances settings set --min-lifetime 24h              # only providers that keep a sandbox running 24h+
compute instances settings set --min-lifetime none             # clear it
compute instances settings set --pause memory                  # only providers that can pause and keep processes
compute instances settings set --pause none                    # clear it
```

`--min-lifetime` is a routing rule (`rules.minLifetimeMs`) for every create on
that lane, including Actions jobs on `compute actions settings set`. A request's
own `--min-lifetime` can raise it but not lower it. It doesn't change the default
timeout. `settings` shows it as `Min lifetime`. `--pause files|memory|none` is
the same kind of rule (`rules.requirePause`): a request's `--pause memory` can
raise `files`, not lower it, and `settings` shows it as `Pause`.

`--routing` takes `auto`, `cheapest`, `custom` (the saved custom order) or a
provider order, which saves it and switches to custom. `--weights` is the
custom order's traffic split by provider (whole percents adding up to 100;
`none` clears it); `--fallback-strategy none|auto|cheapest` says what runs
after the custom order: nothing, or every other provider in that order. BYOK routing is org-wide: `--byok-only` /
`--no-byok-only`, and `--byok-provider <provider>=first|fallback|only` (key
then managed, managed then key, or key alone). `--byok <mode>` is deprecated: it
sets every keyed provider at once.

`costs` calls `GET /api/v1/sandboxes/costs` (`?customerOnly=true` with
`--customer-only`); `--json` prints `{currency, running, settled, totalUsd,
byProvider}`. The `all` row and each provider row split running and settled;
against older servers without the per-provider split, provider rows show `—`
in those columns.

`settings set` (`PATCH /api/v1/sandboxes/settings`, owner/admin) takes
`--warm-pool <provider>[:<region>]=<n>` (`n` from 0 to 16; 0 clears the
entry; repeatable), kept on the org's own key. There are no per-provider
sizes: a sandbox on the org's key boots the routed size (the create's
`--size`, else the Sandboxes default), as on a managed account.
`compute instances settings` prints the resulting `warm pool` rows.

## compute byok

The org's BYOK providers (`/api/v1/providers`): the providers it brings its
own key for, each key's state, and the rate sandbox costs are reported at.
Keys and custom rates serve every product that places sandboxes — Actions
jobs and sandbox creates alike. Reads are open to members; writes need an
owner/admin.

```bash
compute byok                                # every BYOK provider: key state, rate
compute byok show blaxel                    # one provider's key, platform and custom rate
compute byok configure blaxel --field apiKey=… workspace=… --verify
compute byok verify blaxel                  # test the stored key with a real sandbox
compute byok remove blaxel -y               # delete the key
compute byok rate set blaxel 0.09 --per hour
compute byok rate clear blaxel
compute byok concurrency set blaxel 10       # at most 10 sandboxes at once on your key
compute byok concurrency clear blaxel
```

A custom rate is for your own cost reporting (typically what you pay the
provider): sandbox costs on that provider are reported at it instead of the
platform rate. It doesn't change what you're billed, and it applies to
sandboxes created after you set it.

A concurrency limit caps how many sandboxes run on your key at once. At the
limit, new sandboxes skip your key and go to the next provider in your
routing instead of failing; a create fails (429 `concurrency_limit_reached`)
only when every provider it can use is full.

With a user login, run `compute login` again once to pick up the `providers`
scopes these commands need. `compute actions providers configure|verify|remove`
still work but are deprecated in favour of `compute byok`;
`compute actions providers` itself stays the Actions placement inventory
(order, workflow readiness).

## compute org members and invitations

`compute org` also manages who is in the organization, and `compute
invitations` answers your own invitations. Every command takes `--api-key`,
`--base-url`, `--org`, `--allow-untrusted-host` and `--json` (the v1 body on
stdout; on failure the `{ok:false, error:{code, message, httpStatus, hint}}`
envelope on stderr).

```bash
compute org members                                # email, role, name, member id (any member)
compute org invitations                            # pending invitations with their links (owner/admin)
compute org invite bob@example.com --role admin    # member (default) or admin; prints the link
compute org invitations cancel <invitationId> -y
compute org member set-role bob@example.com admin -y   # <member id|email> <member|admin>
compute org member remove bob@example.com -y
compute org leave -y                               # needs a user login
compute invitations                                # your pending invitations (org slug, role)
compute invitations show <invitationId>
compute invitations accept <invitationId>          # no confirmation
compute invitations decline <invitationId> -y
```

The org commands call `/api/v1/organizations/current/…`: the server resolves
`current` to the credential's org. An org API key always acts on its own org;
for a user login `--org <slug>` (or `COMPUTE_ORG`) picks the org through
`X-Org-Slug`, and without it the login's active org is used.

| Command | Route |
|---|---|
| `org members` | `GET /api/v1/organizations/current/members` |
| `org invitations` | `GET /api/v1/organizations/current/invitations` |
| `org invite <email> [--role member\|admin]` | `POST /api/v1/organizations/current/invitations` `{email, role}` |
| `org invitations cancel <invitationId>` | `DELETE /api/v1/organizations/current/invitations/{invitationId}` |
| `org member set-role <member> <member\|admin>` | `GET …/members` to resolve the member, then `PATCH …/members/{memberId}` `{role}` |
| `org member remove <member>` | `GET …/members`, then `DELETE …/members/{memberId}` |
| `org leave` | `POST /api/v1/organizations/current/leave` |
| `invitations` | `GET /api/v1/me/invitations` |
| `invitations show <invitationId>` | `GET /api/v1/invitations/{invitationId}` |
| `invitations accept <invitationId>` | `POST /api/v1/invitations/{invitationId}/accept` |
| `invitations decline <invitationId>` | `POST /api/v1/invitations/{invitationId}/decline` |

**Confirmation.** `invite`, `invitations cancel`, `member set-role`, `member
remove`, `leave` and `invitations decline` ask for confirmation on a terminal
(the prompt names the email, role or org); elsewhere they need `-y`/`--yes`
and exit 1 with a "Pass -y to confirm" hint, changing nothing. `invitations
accept` never asks (it is your own answer); it takes `-y` so scripts can pass
the same flags as `decline`.

**Owners stay in the web app.** `invite --role owner` and `set-role … owner`
are refused locally ("Owner invitations require the web app" / "Owner role
changes require the web app"), and the platform refuses any role change or
removal that targets an owner with 403, which the CLI prints. Members are
named by member id or email; an unknown one exits 1 ("No member …").

**User login.** `org leave`, `invitations`, `invitations show|accept|decline`
need a user login (`compute login`). With an org API key (`bp_…`/`csdk_…`) the
CLI refuses before sending anything; for any other credential without a user
the platform's 403 `user_credential_required` is printed with a `compute
login` hint. Leaving an org also revokes your login's grant for it: if you
logged in for that org, run `compute login` again.

`invite` prints the invitation link and whether the email went out; when the
platform has no email configured (`emailSent: false`), share the link
yourself.

## Sync retention

Sync needs the managed sync snapshot API on the target platform. Copies retain their filtered source capture before destination writes; failure to retain stops the pass. JSON output includes `snapshot: {id, expiresAt}` (or `syncSnapshot` on project creation). Use the returned expiry. Dry runs, unchanged and delete-only passes create no capture; failed destination writes leave an existing capture available.

Maintainers: see [CLI contributor notes](./CONTRIBUTING.md) for bundled engine updates and manifest generation.
