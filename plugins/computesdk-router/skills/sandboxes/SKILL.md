---
name: sandboxes
description: Run real code in ComputeSDK cloud sandboxes — Linux, macOS, Windows and GPU machines. Price and plan a create, run commands and long-running processes, manage files, share live preview URLs, pause, resume and extend sandboxes, start sandbox groups, use templates, run coding agents on sandboxes, and clean up. Use when the user wants to execute, test, build or host code, run a coding agent, asks what a sandbox costs, or asks about their running sandboxes.
---

# ComputeSDK sandboxes

ComputeSDK places cloud sandboxes through its router, on ComputeSDK's managed
accounts (billed from the organization's prepaid credit) or on the
organization's own provider keys (billed by that provider). All usage bills the
organization chosen when the connection was authorized. Provider keys are
managed in the ComputeSDK dashboard, never in chat.

Explicit user instructions win over this skill's defaults. Still never reveal
secrets, and still confirm the org-wide changes marked below.

## Plan and price first

- `sandboxes_get_options` — everything a create can land on, in the router's
  order: managed accounts (with a price per size) and the org's own provider
  keys (`ready` says whether a key can place now). A size with `rate: null`
  isn't sold on that account. Call it when the user asks what they can run on.
- `get_quote` — the provider and region a create would place on, its rate
  (`rateUsd.perHour` is the hourly rate), the estimated cost for the timeout
  and the credit balance. It creates nothing. Use it for large sizes, long
  timeouts, GPUs, macOS or Windows, or whenever cost is the question. Tell the
  user the hourly price.
- `plan_sandbox` — a dry run of `create_sandbox` with the same arguments and
  checks. Its `walk` lists every provider in the order create would try it,
  each `places`, `fallback` or `skipped` with a reason. Use it before pinning
  a provider, or when an OS, GPU, timeout, region or pause requirement might
  not fit.

## Create

`create_sandbox` returns a sandbox `id` and a `placement` (where it landed and
the rate it bills at). Arguments:

- `size`: `xsmall` 1 vCPU / 1 GiB, `small` 1 / 2, `medium` 2 / 4 (the Linux
  default), `large` 4 / 8, `xlarge` 8 / 16, `2xlarge` 16 / 32, `3xlarge`
  32 / 64. Not every provider sells every size.
- `os`: `linux` (default), `macos` or `windows`. macOS places only on
  providers that boot it (Tuist, Offstage, Daytona, Namespace) at `large` and
  up; Windows only on AWS EC2 and Namespace at `small` and up. Either one takes
  no `image`, `template`, `modules` or `gpuClass`.
- `gpuClass`: pre-GA, for organizations on the GPU access list (403
  `gpu_not_enabled` otherwise). Give exactly one of `model` (such as `h100`,
  or a list in order of preference) or `size` (the least memory per GPU, such
  as `gpu-80`), plus optional `count` (1, 2, 4 or 8) and `spot`. `size` is then
  the host's CPU and memory. `gpus_get_options` lists the models, counts and
  prices; `get_quote` and `plan_sandbox` take `gpuClass` too. Not with `os`
  macOS or Windows, `template`, or `credentialSource: "house"`.
- `timeoutMs`: running lifetime in ms (paused time doesn't count); 30 minutes
  when omitted. It is a placement requirement: only providers that offer that
  lifetime are tried. There is no single platform maximum, so check with
  `plan_sandbox` or `get_quote` before a long one. `minLifetimeMs` asks for
  providers that can live at least that long.
- `requirePause`: `files` or `memory` — only providers that can pause (see
  below). Pass it when the user may want to pause later.
- `ports`: ports to open at create, for providers that only open them then
  (Modal, Vercel, Buddy), so `sandbox_url` works on them.
- `label`, `image`, `template`, `modules`, `setupScript`, `prompt`,
  `connections` (model gateways from `list_sandbox_connections`).
- `idempotencyKey`: a fresh key for each sandbox you mean to create, reused on
  every retry of that create.
- Routing for this one call: `strategy`, `only`, `ignore`, `byok`,
  `providerOrder`, or `provider` to pin one (with `region` and
  `credentialSource`: `auto` uses the org's own key, else a managed account;
  `byok` requires the org's key; `house` always uses a managed account).

Setup that takes longer than 20 seconds continues in the background: the
result says `setupStatus: "bootstrapping"`. Poll `get_sandbox` until
`setupStatus` is `"ready"` (or `"failed"`, with `setupError`). Don't create
another sandbox meanwhile.

`create_sandbox_with_access` is the same create plus vault `secrets` (owners
and admins only) or connected GitHub `repos`, or a template that attaches
them. The user must approve it: name the exact secrets, repos, template and
setup script you are asking for.

### Retries and `409 sandbox_create_unresolved`

- A create that errors or times out may still finish. Retry with the same
  `idempotencyKey` and the same arguments: a finished create returns the same
  sandbox instead of a second one.
- `409 sandbox_create_unresolved` (or a 503 with that code) means the first
  create is still being placed. Wait, then retry with the same key or look for
  it with `list_sandboxes`. Never mint a new key to get past it; that starts a
  duplicate sandbox that also bills.
- `409 idempotency_key_reused` means the key went with different arguments.
  Use a new key only if the user wants a new sandbox.

### When nothing fits: `no_provider_fits`

- Prefer `plan_sandbox` or `get_quote` before pinning a `provider`.
- A `404 no_provider_fits` means nothing in the walk can take the request as
  asked (a pinned provider, size, OS, GPU, timeout, region or pause
  requirement). Read the refusal reasons: the error's `details`, the plan's
  skip reasons, and the longest lifetime a provider offers when one is named.
- Then propose a fix: drop the provider pin and let the router place it, or
  change the timeout, size or region. Ask the user before retrying with
  changed arguments, and don't cycle through providers on your own.

### One-off pinning versus org routing

- For one run, pass `provider` (or `only`, `ignore`, `strategy`) on the
  create. That changes nothing for anyone else.
- `sandboxes_update_routing`, `agents_update_routing`, `gpus_update_routing`
  and `sandboxes_update_settings` change the org-wide defaults every member
  gets. Use them only when the user explicitly asks to change default routing,
  such as "always use the cheapest provider" or "never place on provider X".
  They are owners/admins only. Without `confirm: true` they only describe the
  change; apply it with `confirm: true` after the user agrees.
- When the org locks overrides, per-request `strategy`, `byok`, `only`,
  `ignore`, `provider` and `providerOrder` are refused. Say so; don't change
  the lock unless asked.

## Work in the sandbox

- Files: `write_file`, `read_file` (on a directory it lists entries),
  `make_directory`, `remove_path`. Paths are absolute.
- `run_command` returns buffered stdout, stderr and the exit code (default
  timeout 300000 ms). Above 790000 ms it starts a tracked job instead: call
  `wait_process` with its job ID until it exits. Don't rerun the command.
- `start_process` starts a job without waiting and returns a `jobId`. Follow
  up with `wait_process` (up to 20 seconds per call), `process_status`,
  `kill_process`, or `list_processes`. Pass `timeoutMs` for a deadline. For
  REPLs and interactive CLIs, start with `stdin: true`, then send input with
  `write_process_stdin` (`close: true` sends EOF).
- Sandbox tools take `id`; process tools take `jobId`.

## Preview URLs

- `sandbox_url` with the sandbox `id` and `port` returns the public URL. On
  some providers (Tensorlake) it makes every exposed port on that sandbox
  public: mention it.
- The server must listen on `0.0.0.0` and on that exact port. Dev servers
  usually default to `localhost`, and the preview then returns 502 though the
  server runs:
  - Flask: `app.run(host="0.0.0.0", port=N)`
  - Vite: `vite --host 0.0.0.0 --port N --strictPort`, and add the preview
    host to `server.allowedHosts` (Vite 5+ blocks unknown hosts)
  - Next.js: `next dev -H 0.0.0.0 -p N`
- If the provider has no public ingress, say so and offer to recreate the
  sandbox with that provider in `ignore`.

## Lifetime: pause, resume, extend, destroy

- `pause_sandbox` uses the provider's native pause (409 `pause_unsupported`
  when it has none; create with `requirePause` to avoid that). While paused,
  compute isn't billed, the timeout doesn't run, and commands, files and ports
  are refused. A managed-account sandbox pays for its disk instead and first
  reserves storage credit (402 when it can't). A sandbox paused for 7 days is
  destroyed.
- `resume_sandbox` starts it again with its files.
- `extend_sandbox`: `timeoutMs` is the new total running time since creation,
  not an increment. It may be refused (409 `extend_unsupported` or
  `extend_exceeds_provider_limit`); a managed-account sandbox reserves credit
  for the added time first (402 when it can't).
- `destroy_sandbox` when the work is done. Sandboxes bill while they run, so
  always clean up unless the user wants one kept.

## Sandbox groups

- `create_sandbox_group` starts `count` sandboxes that are handed back
  together once ready, for batches that should start at the same moment. It
  takes the `create_sandbox` arguments (except `gpuClass`) plus `spares`,
  `readyTimeoutMs`, `deadlineMs` and `idempotencyKey`. It answers at once with
  `state: starting`.
- `get_sandbox_group` with `wait: true` until `state` is `ready`, `partial` or
  `failed`. Each sandbox it lists works with `run_command` and the other tools.
- `release_sandbox_group` destroys every sandbox in the group, the ready ones
  included.
- Each sandbox bills. Quote one and multiply by `count`, and confirm before
  starting a large group.

## Templates

- `list_sandbox_templates` lists the built-in starters (`claude-code`,
  `codex`, `pi`, `hermes`, `openclaw`, …) and the org's own templates;
  `get_sandbox_template` shows one. Start from one with `template` on
  `create_sandbox`. Prefer a cached template over installing heavy modules on
  every create.
- `create_sandbox_template`, `update_sandbox_template`,
  `build_sandbox_template`, `delete_sandbox_template` and
  `set_template_warm_pool` manage them. Org-shared templates and warm pools
  are for owners/admins; members manage their own private templates.

## Agents on sandboxes

- `create_agent` makes a persistent agent sandbox (Claude Code, OpenCode, Pi,
  Hermes, …) you can keep talking to. Pick its model source from
  `list_agent_model_sources`. It can take a first `prompt`. It runs until
  deleted unless given `timeoutMs`, and bills until deleted: say so.
  `create_agent_with_access` also clones GitHub repos for it; name the exact
  repos for the user's approval.
- `list_agents`, `get_agent` (`wait: true` holds while setup runs),
  `prompt_agent` (one turn at a time; follow-ups continue the session), and
  `get_agent_replies` (`wait: true` holds while the newest turn runs). Check
  back with `get_agent_replies` instead of re-prompting.
- `pause_agent` and `resume_agent` pause and resume an agent's sandbox
  (`pause_sandbox` refuses agents). `destroy_agent` deletes it: without
  `confirm: true` it only says what it would destroy.
- `agents_get_routing` shows where agents are placed; `agents_update_routing`
  changes that for the whole org (only when asked; see above).
- A plain sandbox can run a harness too: `create_sandbox` with `modules`
  (`claudecode`, `opencode`, `pi` or `codex`) and `prompt`, then
  `prompt_sandbox` and `get_sandbox_replies`. `create_sandbox_fleet` starts up
  to 50 of them, each with its own conversation.
- Coding tasks: `start_coding_tasks` runs a coding agent on its own fresh
  sandbox against a GitHub repo and reports back. Follow with
  `list_coding_tasks` and `get_coding_task`; `answer_coding_task` when it asks
  a question, `revise_coding_task` for feedback on its pull request,
  `cancel_coding_task` to stop it, `get_coding_task_files` for its files.

## Scope, credit and secrets

- The user sees every sandbox they created through a connected assistant in
  that org, including earlier sessions. Other members' sandboxes, the warm
  pool and CI sandboxes are never visible; "not found" on someone else's id is
  expected.
- `get_profile` returns the connection's identity: an opaque `id`, and
  `nickname`, the name of the billed org.
- `insufficient_credits`: the org is out of prepaid credit. Tell the user an
  org owner or admin can add credit in the ComputeSDK dashboard, and that
  https://www.computesdk.com/pricing explains how credit works. Never share a
  checkout, top-up or billing link.
- Never print, echo, or write secrets — not in commands, files, env values, or
  tool output.

## Spend and settings

- `sandboxes_get_costs` — running and settled spend, by provider.
- `sandboxes_get_settings` — placement settings (provider order, warm pool).
- `sandboxes_get_routing` and `gpus_get_routing` — the org's routers and
  routing rules.
