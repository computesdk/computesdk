---
name: compute-sandboxes-cli
description: Drive ComputeSDK Sandboxes from a shell with `compute sandboxes` (same group as `compute instances` and `compute sbx`) from @computesdk/cli 2.x — create sandboxes on ComputeSDK's managed accounts or your org's providers, run an agent on one (`--template claude-code --prompt …`), run commands (one-shot `run`, `exec`, detached `spawn`), serve ports, copy files, get preview URLs, and take snapshots. Use when creating, running commands in, or managing ComputeSDK sandboxes from a shell.
---

# `compute sandboxes` — ComputeSDK Sandboxes from the shell

The `compute` CLI (`@computesdk/cli`) drives the ComputeSDK Platform at `https://platform.computesdk.com`: it places a sandbox on ComputeSDK's managed accounts or your organization's own provider credentials via `/api/v1/sandboxes` and lets you exec commands, spawn processes, move files, resolve preview URLs, and snapshot — all without embedding a provider SDK.

`compute sandboxes`, `compute instances` and `compute sbx` are one command group (this skill writes `sandboxes`); the everyday commands also sit directly under `compute` (`compute new`, `exec`, `run`, `destroy`, …). Requires @computesdk/cli **2.x**; creating sandboxes requires the org to have **Sandboxes enabled** (403 otherwise), and usage bills to the org.

## Install, auth, output

```bash
npm i -g @computesdk/cli        # or: npx @computesdk/cli <cmd>
compute --version               # must show 2.x
```

If `--version` shows 1.0.x, an old standalone binary (`~/.local/bin/compute`) is shadowing the npm install — remove it.

- **First time on a machine:** `npx @computesdk/cli@latest init` signs in, adds the ComputeSDK MCP server to Claude Code, Codex, Cursor and Factory Droid, and installs these skills (`--yes --json` for agents; `--dry-run` to preview).
- **Interactive:** `compute login` — OAuth device flow (open the URL, enter the code). `compute logout` clears it. One login covers `compute sandboxes`, `compute actions`, and `compute bench`.
- **Non-interactive (CI, agents):** prefer an org API key (create under Settings → API keys on the platform). Credential resolution order: `--api-key <key>` → `COMPUTE_API_KEY` → `BENCHMARKS_PLATFORM_API_KEY` (legacy) → stored `compute login` session.
- **Another platform host:** `--base-url <url>` or `COMPUTE_PLATFORM_URL`. Non-`computesdk.com` hosts also need `--allow-untrusted-host`, which applies to explicit keys only — stored logins are never sent there.
- **Multi-org accounts (2.1+):** `compute org list` shows your orgs, `compute org use <slug>` sets the persisted active org, `compute org current` (or `compute whoami`) shows the user + active org. Org selection per command resolves `--org <slug>` → `COMPUTE_ORG` → the login's saved org; the `compute login` approval screen also offers an org picker. Org API keys are tied to one org — `--org`/`COMPUTE_ORG` don't apply to them.
- **Agents:** always pass `--json` — machine-readable success output, and failures come back on stderr as a single error envelope.
- `insufficient_scope` or 401 errors → run `compute login` again.
- Never echo, print, or commit API keys or secrets; read them from environment variables.

## Discover providers

Use `compute sandboxes options --json` for current managed sizes and prices
and BYOK readiness. Use `compute byok list --json` for the org's full list of
BYOK integrations, including providers without keys. See the
[provider catalog](https://github.com/computesdk/computesdk/blob/main/docs/providers/README.md)
for IDs and starters.

`compute new <provider>` or `compute sandboxes create --provider <provider>`
narrows placement to that provider while keeping the org's account mode.
Add `--managed` or `--byok` to require that account type. Use
`compute sandboxes route --provider <provider> --size small --json` to preview
placement.

## Commands

```bash
compute sandboxes create [--provider e2b,daytona] [--strategy auto|cheapest|custom] [--ignore modal] [--byok|--managed]
    [--size small|medium|large|xlarge] [--template <id-or-slug>] [--module <id>...] [--prompt <text>] [--repo <owner/repo>...]
    [--label <l>] [--image <img>] [--snapshot-id <id>] [--cpus <n>] [--memory-mb <n>]
    [--disk-mb <n>] [--timeout-ms <ms>] [--min-lifetime 72h] [--pause files|memory] [--secret <vaultName>...]
    [--region us-west,us-east] [--region-prefer]
    # compact one-liner by default; -q prints only the ID, --verbose the details
    # --dry-run: run every create check, print the plan (walk verdicts, hold vs balance); creates nothing, exit 1 if it can't place
compute sandboxes route [--size|--cpus/--memory-mb/--disk-mb] [--provider ...] [--strategy ...] [--region <regions>] [--region-prefer]
    [--timeout-ms <ms>] [--min-lifetime 72h] [--pause files|memory]
    # dry-run of a create: provider/box, rate, est. cost, balance, ok or a reason code
compute sandboxes list [--status creating|running|paused|destroyed] [--limit n] [--cursor c]
compute sandboxes get <id>          # provider, placement, cost
compute sandboxes destroy [id]      # ALWAYS destroy when done — sandboxes bill while running
compute sandboxes extend [id] --for 2h | --to 6h   # keep it running 2h more from now | 6h of running time in total (paused time never counts)
compute sandboxes pause [id]       # no compute billed, timeout stopped; managed accounts reserve 7 days of disk storage; destroyed after 7 days paused
compute sandboxes resume [id]      # back with the running time it had left; prints the storage charged

compute sandboxes use <id> | use --clear   # mark/clear this directory's current instance
compute sandboxes run [create flags] [--keep] [-d|--detach] [--yes] -- <cmd...>
    # create+spawn+stream in one shot; destroys the instance at the end.
    # --keep keeps it (becomes current), -d returns immediately, -q prints only the ID.
    # TTY Ctrl-C asks Destroy/keep/detach; non-TTY Ctrl-C destroys.
compute sandboxes serve [id] --port <n> [--cwd <dir>] [-e K=V] -- <cmd...>
    # spawn a server, wait until the port listens on a public addr, print the URL.
    # Loopback-only binds fail with the 0.0.0.0 hint; -q prints only the URL.
compute sandboxes cp <src> <dst>              # one side local, one side [id:]/abs/path
    # copies files/dirs in both directions; -q prints nothing.

compute sandboxes exec [id] [--timeout <seconds>] <command...>   # long timeouts follow a tracked process
compute sandboxes spawn [id] [--cwd <dir>] [-e K=V]... [--stdin] <command...>  # detached; returns a job ID
compute sandboxes ps [id]
compute sandboxes logs <id> <jobId> [-f|--follow]           # stream until exit
compute sandboxes wait <id> <jobId> [--timeout-ms]          # job keeps running on timeout
compute sandboxes kill <id> <jobId> [--signal SIGKILL]
compute sandboxes stdin <id> <jobId> [--data|--file|--base64|piped]  # needs spawn --stdin
compute sandboxes close-stdin <id> <jobId>

compute sandboxes ls <id> [path]
compute sandboxes cat <id> <path>
compute sandboxes write <id> <path> [--content|--file <local>|stdin]   # absolute paths
compute sandboxes mkdir <id> <path>
compute sandboxes rm <id> <path>

compute sandboxes url [id] --port <n> [--protocol <p>]      # public preview URL
compute sandboxes settings                                # org routing policy (admin: PATCH via `settings set`)
compute sandboxes settings set [--routing auto|cheapest|custom|daytona,e2b] [--weights daytona=70,e2b=30|none] [--fallback-strategy none|auto|cheapest]
compute sandboxes settings set [--[no-]byok-only] [--byok-provider e2b=first|fallback|only ...]   # org-wide BYOK routing
compute sandboxes settings set --min-lifetime 24h|none    # routing rule: only providers that keep a sandbox running that long
compute sandboxes settings set --pause files|memory|none  # routing rule: only providers that can pause (memory: processes survive)
compute sandboxes snapshots <id>                            # list
compute sandboxes snapshot <id> [--label <l>]               # snapshot a running box
compute sandboxes snapshot-delete <id> <snapshotId>
```

## Typical workflow

```bash
compute sandboxes route --size medium --json                       # where it would land and the rate
ID=$(compute sandboxes create --size medium --json | jq -r .id)
compute sandboxes write $ID /app/server.py --file ./server.py
compute sandboxes exec $ID pip install flask
compute sandboxes spawn $ID --cwd /app python /app/server.py        # returns a job ID
compute sandboxes logs $ID <jobId> --follow                         # Ctrl-C detaches; the job keeps running
compute sandboxes url $ID --port 5000                               # → https://...
compute sandboxes destroy $ID
```

`logs --follow` blocks until the job exits, so for a long-running server it never returns — detach with Ctrl-C (or run `url`/`destroy` from another shell) before continuing.

**Command flags pass through to the sandbox (2.1.1+).** Put CLI options *before* the command — everything after the command's first word goes to the sandboxed program untouched. `exec $ID uname -a` runs `uname -a` (not "unknown option"); `spawn $ID --cwd /app npm run dev` runs the dev server with its flags. Options may sit before `<id>` or between `<id>` and the command; a bare `--` ends option parsing explicitly (`exec $ID -- ls -la`). Unknown leading flags error with a hint instead of reaching the sandbox. `create --json` prints the sandbox object itself, so its id is `.id` (REST `POST /api/v1/sandboxes` wraps it: `.sandbox.id`).

create → write/exec → `spawn` for servers → `url --port` → **destroy**.

## Run an agent on a sandbox

A sandbox can start with an agent harness installed and a first prompt — an agent running on the sandbox:

```bash
compute sandboxes create --template claude-code --prompt "Fix the failing test in the repo" --repo myorg/myrepo --json
compute templates list --json        # the harness and org templates you can start from
```

Talk to it afterwards, and fan out:

```bash
compute sandboxes prompt $ID "Now run the tests" --wait        # a follow-up continues the session; --new starts another
compute sandboxes replies $ID --limit 3 --json
compute sandboxes fleet --count 10 --module pi --prompt "Review one package each" --json   # up to 50 promptable sandboxes
compute agents create pi --prompt "…" --wait --json               # a persistent agent: prompt, replies, pause, resume, destroy
compute tasks start --repo owner/repo --brief "…" --deliver pr --wait   # a coding task on its own sandbox (or a fleet: --tasks-file)
```

Over MCP the same are `prompt_sandbox` / `get_sandbox_replies` / `create_sandbox_fleet`, `create_agent` / `prompt_agent` / `get_agent_replies`, and `start_coding_tasks`. `--wait` exits 1 unless the turn (or task) ends done. Shortcuts: `run` does create→spawn→stream→destroy in one command; `serve` does spawn→wait-for-port→print-URL.

## Current instance

Most commands take `[id]` **optional**: resolution order is explicit `<id>` arg → `COMPUTE_INSTANCE` env var → this directory's stored pick (`~/.benchsdk/current-instances.json`, keyed by git root + org). `create` sets the pick (`--no-use` skips), `use <id>` sets it by hand, `use --clear` and `destroy` clear it, and a stale pick (404) clears itself. **Agents: pass the ID explicitly or `export COMPUTE_INSTANCE=<id>` — don't rely on the per-directory pick, which a human may have set for a different task.**

## Sizes, regions and pricing

- **Regions:** `--region` takes standard areas (`us`, `us-east`, `us-central`, `us-south`, `us-west`), one or a comma list, tried in order. It is strict: the create fails if no provider can place in a listed area. Add `--region-prefer` to fall back to the rest of your routing order instead. With exactly one `--provider`, `--region` also takes that provider's own region id: `--provider vercel --region sfo1` places exactly there, and `--provider vercel --region us-west` places on Vercel's us-west id (`sfo1`). Leave `--region` out and your org's region rules apply (by default, no region preference). `--region-class` is the old name and still works, and so does `--region-only`, now the default.
- **Platform sizes** are the normal way to say how big a box should be: `small` = 1 vCPU / 2 GB, `medium` = 2 / 4 GB (the default — a size-less, resources-less create lands on medium), `large` = 4 / 8 GB, `xlarge` = 8 / 16 GB. Raw `--cpus`/`--memory-mb`/`--disk-mb` stay for advanced use and can't be combined with `--size`.
- **Quote before you buy:** `compute sandboxes route` (`quote` is its older name) is a dry-run of the create — it prints the provider and box, rate, and est. cost/required hold/balance (one item per line), ending `ok` or a reason code. Nothing is created. Every rate the CLI prints shows all three units, per hour first: `$0.1008/hr · $0.00168/min · $0.000028/s`. **When telling a user the price, quote the per-hour number.** Money amounts (balance, est. cost, holds) print as `$1,234.56`.
- **Error codes:** `insufficient_credits` (top up first), `no_provider_configured` (no managed or BYOK provider can take the request — configure one with `compute byok` or fix `--provider`/`--ignore`).

## Pitfalls

- **Long commands:** `exec --timeout <seconds>` follows a tracked process above 790 seconds. Use `--detach` or `spawn` for work you don't want to wait for.
- **Preview URLs:** the server must listen on `0.0.0.0` on the exact `--port`, or the preview 502s. Flask: `app.run(host="0.0.0.0", port=N)`. Vite: `vite --host 0.0.0.0 --port N --strictPort` plus `server.allowedHosts` covering the preview host (e.g. `.bl.run`). Next.js: `next dev -H 0.0.0.0 -p N`.
- **Tensorlake:** `url` makes every exposed port on that sandbox public, not just the one you asked for.
- **`--secret`** names an org-vault secret injected into the sandbox environment (repeatable); manage vault items with `compute actions vault` (see the `compute-actions-cli` skill).
- **Narrow, don't bypass:** `--provider` limits placement to those providers through your saved routing, `--ignore` skips some, `--strategy` reorders managed accounts for one create, and `--byok`/`--managed` pick the account type. (The older `--order` still works but skips your router.) Snapshot support varies by provider and account type.
- Destroy is verified — it settles billing only once the provider confirms the box is gone; a 502 means retry.


## References

- [CLI reference](https://github.com/computesdk/computesdk/blob/main/docs/platform/cli.md)
- [Routing guide](https://github.com/computesdk/computesdk/blob/main/docs/guides/routing.md)
- [REST API](https://github.com/computesdk/computesdk/blob/main/docs/platform/api-reference.md#sandboxes)
- Use the `sandbox-router` skill for TypeScript SDK, REST and MCP workflows.
