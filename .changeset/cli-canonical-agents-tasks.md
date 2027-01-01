---
"@computesdk/cli": patch
---

`compute agents` now drives the canonical `/api/v1/agents` API: agents on sandboxes (Claude Code, OpenCode, Pi, Hermes, …) with `list`, `create <kind>` (`--prompt`, `--subscription`, `--gateway`/`--model`, `--repo`, `--env`, `--body`, `--wait`), `get --wait`, `destroy`, `pause`, `resume`, `prompt [--new] [--wait]`, `replies [--turn] [--wait] [--wait-timeout]`, `model-sources` and `routing`. The legacy managed-agents commands (`run`, `session`, `send`, `events`, `stop`, `sessions`, `update`) and their `/api/v1/agent-sessions` API are removed. New `compute tasks` drives coding tasks over `/api/v1/tasks` (`start` one or a fleet with `--tasks-file`, `list --fleet --state`, `get --wait`, `answer`, `revise`, `cancel`, `files -o`), and `compute sandboxes prompt|replies|fleet` prompt any sandbox with a harness module and create up to 50 at once.
