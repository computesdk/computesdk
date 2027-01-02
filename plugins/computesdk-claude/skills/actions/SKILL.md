---
name: actions
description: Work with the org's ComputeSDK Actions CI runs — list connected repos, branches and workflows, dispatch workflow runs, watch runs, read job logs and artifacts, cancel, re-run and archive runs. Use when the user asks about CI status, a failing run or test, or wants to kick off a workflow.
---

# ComputeSDK Actions (CI)

Actions runs GitHub-Actions-style workflows on ComputeSDK sandboxes, placed by
the same router as sandboxes. The org's repos are connected through the
ComputeSDK GitHub App: only repos already synced there are visible, and there
is no GitHub sign-in in chat.

If the org has never connected anything, list and get tools return a `setup`
block (`reason: "no_git_connection"`) with a message and an
`actionsSettingsUrl`. Show it to the user as-is: an org owner or admin must
install the GitHub App and enable repos there before any Actions tool returns
data.

## Read runs and logs

1. `actions_list_repos` — the org's connected repos (enabled or not, with
   their workflow paths and poll state). `actions_list_branches` lists one
   repo's watched branches and open pull requests. `actions_list_workflows`
   (optionally scoped by `repoFullName`) lists the runnable workflows; each
   carries `dispatchable` and its `inputs`.
2. `actions_list_runs` — recent runs, newest first. Filters: `repo`, `refs`,
   `statuses` (`passed|failed|running|cancelled|none`), `query`. For older
   history, `actions_list_run_days` gives the days to read one at a time.
   `actions_get_run` returns one run with jobs, steps, and the output tail.
3. `actions_get_job_logs` — a job's log. It defaults to the last 64 KB; logs
   can be huge, so read the tail first. For earlier lines, read forward from
   `fromOffset: 0` and continue from each `nextOffset` (offsets grow toward
   newer output; you can't page backward from the tail). `stepOrdinal`
   narrows to one step (0-based). Output is already secret-redacted.
4. `actions_list_job_artifacts` — a job's artifacts with sizes and expiry.
5. `actions_list_schedule` — daily totals and upcoming scheduled runs.
6. `actions_get_run_state` — how a run was configured and placed, when the
   user asks why it ran where or how it did.

## Dispatch and manage runs

- `actions_dispatch_workflow` — pass a stored `workflowId`, or
  `repoFullName` + `workflowPath` for a file that exists only on the dispatch
  ref. `ref` is required; `inputs` are the workflow_dispatch values.
  `manual: true` runs a workflow that doesn't declare `workflow_dispatch`.
- `actions_rerun_run` and `actions_cancel_run` take a `runId`.
- `actions_archive_runs` archives up to 100 runs (or restores them with
  `archived: false`). Without `confirm: true` it only describes the change.

**Dispatching and re-running use real compute.** When the user asked for the
run, that is the go-ahead; when you decide to start one yourself, confirm
first. A 403 is one of two things: `insufficient_scope` means the connection
was authorized before `actions:write` existed, so the user must reconnect and
approve again; a permission message means the user isn't an org owner or
admin, so tell them and don't retry.

## Setup and settings (owners/admins)

- `actions_list_installations` — connected GitHub accounts and repo counts.
  To connect another, `actions_get_install_link` returns the Settings →
  Actions page; the install is the user's to do. Slack works the same way
  (`actions_get_slack`, `actions_get_slack_install_link`).
- `actions_get_settings` and `actions_list_providers` — placement settings
  and the providers Actions can place on. `actions_get_routing` shows the
  Actions router.
- Changes: `actions_update_settings`, `actions_update_workflow` (turn a
  workflow on or off, its providers, its snapshot cap), `actions_update_repo`,
  `actions_poll_repo`, `actions_sync_repos` and `actions_update_routing`.
  Without `confirm: true` each only describes the change; apply it with
  `confirm: true` after the user agrees. `actions_update_routing` changes the
  org-wide default for every run: use it only when the user explicitly asks
  to change default routing.
- Vault secrets are managed in the ComputeSDK dashboard. Listing their names
  (`actions_list_vault`) needs an org API key, so an assistant connection
  can't list them, and no tool ever returns a value.

## Workflow details

- Runs are org resources: the user sees every run in the org, including ones
  other members started. "Not found" on an id from another org is expected.
- A dispatched run may take a moment to report jobs. Poll `actions_get_run`;
  don't dispatch again. A duplicate dispatch with the same `requestId`
  returns the existing run instead of a second one.
- A run's `blockedReason` explains refusals (no usable provider, fork pull
  request policy, …); a job's `failureReason` explains a refused placement.
- Never print, echo, or write secrets — not in commands, inputs, files, or
  tool output.
