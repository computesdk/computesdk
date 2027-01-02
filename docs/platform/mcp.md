---
description: >-
  Connect Claude, ChatGPT, Claude Code, Codex, Cursor and other agents to the
  ComputeSDK Platform through its remote MCP server: run code and agents on
  cloud sandboxes, work with Actions CI, route across providers, manage
  provider keys and read benchmark results.
---

# MCP server (Claude, ChatGPT and other assistants)

The ComputeSDK Platform has a remote [Model Context Protocol](https://modelcontextprotocol.io) server. Connect it to an AI assistant and the assistant can create cloud sandboxes, run an agent on one, run commands and long-running processes, read and write files, share a preview URL for a server it starts, work with your org's Actions CI runs, change routing, manage provider keys, and read benchmark results.

**Server URL:** `https://platform.computesdk.com/mcp` (streamable HTTP)

Nothing runs on your computer: every tool call goes to this server, and commands run inside cloud sandboxes.

The standalone Sandbox Router skill is available with
`npx skills add computesdk/computesdk --skill sandbox-router`.
See the connection instructions below to enable the MCP tools.

## Connect

### Coding agents on your machine: `compute init`

One command signs the CLI in, finds Claude Code, Codex, Cursor and Factory Droid, adds this server to each, and installs the ComputeSDK skills:

```bash
npx @computesdk/cli@latest init              # asks before it changes anything
npx @computesdk/cli@latest init --dry-run    # show the plan; change nothing
npx @computesdk/cli@latest init --yes --json # for agents: never prompts
```

`--client claude-code,codex` picks clients, `--scope project` writes this directory's config (`.mcp.json`, `.cursor/mcp.json`, `.factory/mcp.json`) instead of your user config, and `--auth api-key` makes clients send `$COMPUTE_API_KEY` instead of signing in with OAuth (Codex, Cursor, and Claude Code at project scope). Running it again changes only what differs. See the [CLI docs](cli.md#compute-init).

By hand, per client:

- **Codex:** `codex mcp add computesdk --url https://platform.computesdk.com/mcp`, then `codex mcp login computesdk`.
- **Cursor:** add `{"mcpServers": {"computesdk": {"url": "https://platform.computesdk.com/mcp"}}}` to `~/.cursor/mcp.json`.
- **Factory Droid:** `droid mcp add computesdk https://platform.computesdk.com/mcp --type http`, then `droid mcp auth computesdk`.

### Claude

- **Claude (web and desktop):** add ComputeSDK from the connectors directory, or go to **Settings → Connectors → Add custom connector** and enter the server URL.
- **Claude Code:** install the **ComputeSDK** plugin (package ID `computesdk-router`), which adds the server and skills that help Claude use the tools well:

  ```
  /plugin install computesdk-router --marketplace computesdk/computesdk
  ```

  That one-step form needs Claude Code 2.1.275 or later. On any version, add the marketplace first, then install the plugin:

  ```
  /plugin marketplace add computesdk/computesdk
  /plugin install computesdk-router@computesdk
  ```

  Or add only the server: `claude mcp add --transport http computesdk https://platform.computesdk.com/mcp`

The Claude plugin installs from [`plugins/computesdk-claude`](https://github.com/computesdk/computesdk/tree/main/plugins/computesdk-claude). That folder is a Claude-only package with its own 512×512 `.claude-plugin/icon.png`. Its skills, README, `.mcp.json` and `LICENSE` are synced from the canonical [`plugins/computesdk-router`](https://github.com/computesdk/computesdk/tree/main/plugins/computesdk-router) package, which ChatGPT, Cursor and Devin use. Contributors edit skills and the README in `plugins/computesdk-router/`, then run `node scripts/sync-claude-plugin.mjs`. CI fails a pull request whose copy drifts (`node scripts/sync-claude-plugin.mjs --check`). The Claude directory submission (`claude.ai/directory/manage`) uses the folder `plugins/computesdk-claude`.

### ChatGPT

Open [**ComputeSDK** in ChatGPT](https://www.computesdk.com/chatgpt), select **Install**, then **Connect**: sign in and pick the organization to use. In developer mode you can also add the server URL as a custom MCP app.

### Other MCP clients

Any client that supports remote MCP servers with OAuth works: point it at the server URL. Clients that can send headers can use an org API key instead of OAuth (`Authorization: Bearer <key>`); create one under **Settings → API keys** on the platform.

## Sign-in and permissions

The first time the assistant uses a tool, a ComputeSDK sign-in opens in your browser:

1. Sign in to your ComputeSDK account.
2. Choose the organization the connection uses. Usage is billed to that org.
3. Approve the permissions. Each is listed, with what it allows and how many tools need it, under [Permissions (scopes)](#permissions-scopes) below.

**Read-only access:** turn on **Read-only access** on the approval screen to grant only the read permissions (plus staying signed in). The assistant can then look but can't create, run, change or delete anything. Connect again without it to allow changes.

Settings changes, provider keys and repo controls also need you to be an org owner or admin. To disconnect, remove the app in **Settings → Connected apps** on the platform, or remove the connector in your assistant.

## What the assistant can do

**Sandboxes**

- See what you can run on and what each size costs (`sandboxes_get_options`), price one create (`get_quote`), or dry-run it with every check (`plan_sandbox`).
- Create a sandbox (`create_sandbox`), on the router's choice or a provider you name, on your own keys or ComputeSDK's managed accounts. For one create or quote, `strategy` picks the router's order (`auto`, `cheapest` or your saved `custom` order), `only` limits it to some providers and `ignore` skips some. Start from a template (`list_sandbox_templates`), or create several at once (`create_sandbox_group`).
- Run commands (`run_command`), start long-running processes (`start_process`, `process_status`, `wait_process`, `kill_process`, `write_process_stdin`), and work with files (`write_file`, `read_file`, `make_directory`, `remove_path`).
- Get a public preview URL for a port a server listens on (`sandbox_url`).
- Extend, pause and resume a sandbox where its provider supports it (`extend_sandbox`, `pause_sandbox`, `resume_sandbox`).
- List, inspect and destroy sandboxes (`list_sandboxes`, `get_sandbox`, `destroy_sandbox`), and see spend (`sandboxes_get_costs`).
- `list_sandboxes` shows the sandboxes you created through the assistant; owners and admins can pass `scope: "org"` for the whole org. A private agent sandbox is visible only to the person who created it, even to owners and admins.

**Agents on sandboxes**

- Create an agent (a persistent sandbox running Claude Code, OpenCode, Pi, Hermes, …), prompt it and read its replies (`create_agent`, `prompt_agent`, `get_agent_replies`); list, pause, resume and destroy agents (`list_agents`, `get_agent`, `pause_agent`, `resume_agent`, `destroy_agent`).
- Any sandbox created with a harness module (`claudecode`, `opencode`, `pi`, `codex`) takes prompts too (`prompt_sandbox`, `get_sandbox_replies`), and `create_sandbox_fleet` creates up to 50 of them at once, each with its own first prompt.
- Hand a coding task to an agent on its own sandbox and follow it (`start_coding_tasks`, `get_coding_task`, `answer_coding_task`, `revise_coding_task`, `get_coding_task_files`, `cancel_coding_task`).
- An agent is a normal sandbox: its id is its sandbox id, listed and destroyed like any other. The CLI twin is `compute agents`, `compute sandboxes prompt|replies|fleet` and `compute tasks`.

**GPUs, macOS and Windows**

- A GPU is an option on a sandbox, pre-GA and for organizations on the GPU access list: pass `gpuClass` to `create_sandbox`, `plan_sandbox` or `get_quote` (the same field as on `POST /api/v1/sandboxes`). `gpus_get_options` lists the models, counts and prices, and the GPU lane's routing is `gpus_get_routing` / `gpus_update_routing`.
- macOS and Windows machines are an `os` choice on the same tools (`macos`, `windows`; Linux by default).

**Routing**

- Read and change each lane's router — Sandboxes, Agents, GPUs and Actions — with `<lane>_get_routing` / `<lane>_update_routing` (owners and admins; changes need `confirm: true`).

**Actions (CI)**, for repos connected through the ComputeSDK GitHub App:

- List repos, branches, workflows, runs and the schedule; read a run, its jobs and step logs (logs are secret-redacted).
- Dispatch, cancel and re-run runs (any org member).
- Poll a repo, and change repo, workflow and Actions settings (owners and admins).

**Provider keys**

- List the providers your org can bring its own key for, with key status and a masked hint, verify or remove a key, and set reporting rates and concurrency limits. Key values are never returned, and never accepted over MCP.

**Benchmarks**

- Read benchmarks, runs, per-provider results, reliability and worker logs.

Billing, top-ups and org membership tools are available to org API keys only; assistants connected with OAuth manage those on the platform.

## Tools

This list is generated from the server's own tool definitions (`lib/mcp/tools.ts` in the platform), so the counts, types and permissions match what `tools/list` returns. To refresh it, run `npm run mcp:docs -- --target <path to this file>` in the platform repo.

<!-- mcp-tools:start — generated from benchmarks-platform lib/mcp/tools.ts by scripts/mcp-docs.mjs; do not edit by hand -->

141 tools in total: an assistant connected with OAuth sees 123; an org API key sees all 141 (the other 18 in Actions (CI), Benchmarks, Billing, Organization need first-party scopes). Each tool is a **Read** (changes nothing), a **Write** (changes something you can undo) or a **Sensitive write** (`destructiveHint: true`: it can't be undone, spends money or compute, runs code, makes something public or reaches org-wide access, so a client should ask first). Every tool publishes `readOnlyHint`, `destructiveHint` and `openWorldHint` annotations, its scopes and its full input schema in `tools/list`.

### Permissions (scopes)

| Scope | Who can hold it | Allows | Tools |
|---|---|---|---|
| `sandboxes:read` | OAuth assistants and API keys | List and inspect your sandboxes, files, processes, and URLs | 29 |
| `sandboxes:write` | OAuth assistants and API keys | Create and destroy sandboxes, run commands, write files and processes | 36 |
| `actions:read` | OAuth assistants and API keys | Read Actions runs, jobs, logs, and settings | 17 |
| `actions:write` | OAuth assistants and API keys | Dispatch and manage Actions runs and settings | 10 |
| `providers:read` | OAuth assistants and API keys | List your BYOK providers, their key status, and rates | 2 |
| `providers:write` | OAuth assistants and API keys | Manage BYOK provider keys and custom reporting rates | 5 |
| `feedback:write` | OAuth assistants and API keys | Send MCP tool feedback to ComputeSDK | 1 |
| `offline_access` | OAuth assistants and API keys | Keep access after you sign out (refresh token) | 0 |
| `benchmarks:read` | OAuth assistants and API keys | Read benchmarks, runs, and results | 23 |
| `benchmarks:write` | Org API keys and ComputeSDK's own CLIs | Create and manage benchmarks, runs, and results | 8 |
| `billing:read` | Org API keys and ComputeSDK's own CLIs | Read balance, ledger, and top-ups | 3 |
| `vault:read` | Org API keys and ComputeSDK's own CLIs | List vault secret names and metadata | 1 |
| `org:read` | Org API keys and ComputeSDK's own CLIs | Read your organizations and switch the active organization | 1 |
| `org:admin` | Org API keys and ComputeSDK's own CLIs | Administer the organization | 5 |

A tool that changes state behind a `:read` scope (such as `sandbox_url`, which can make a port public) also needs that resource's `:write` scope. Settings, provider keys and repo controls also need an org owner or admin.

### Feedback (1)

Tell ComputeSDK when a tool got in the way.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `send_feedback` | Write | `feedback:write` | Report a broken, confusing or missing MCP capability to ComputeSDK. |

### Sandboxes (23)

Price, plan, create and drive sandboxes: commands, processes, files, preview URLs, pause/resume and lifetime.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `get_profile` | Read | `sandboxes:read` | Returns the profile for this connection: a stable, opaque id plus the organization it bills. |
| `list_sandboxes` | Read | `sandboxes:read` | List sandboxes, newest first unless `sort` says otherwise. |
| `extend_sandbox` | Write | `sandboxes:write` | Extend a running sandbox's lifetime. |
| `pause_sandbox` | Write | `sandboxes:write` | Pause a running sandbox with its provider's native pause (409 pause_unsupported when it has none). |
| `resume_sandbox` | Write | `sandboxes:write` | Resume a paused sandbox. |
| `get_sandbox` | Read | `sandboxes:read` | Get a single sandbox by id, including its attach descriptor. |
| `get_quote` | Read | `sandboxes:read` | Quote a sandbox create before making it: which provider and region it would place on, the size tier, the rate in USD per second/minute/hour, the estimated cost for the timeout and the prepaid credit balance. |
| `create_sandbox` | Write | `sandboxes:write` | Create a new sandbox for the organization (supports templates, modules, model gateway connections, setupScript, prompt, and idempotencyKey). |
| `create_sandbox_with_access` | Sensitive write | `sandboxes:write` | Create a sandbox with sensitive organization access: vault `secrets` (org admin/owner only) and/or connected GitHub `repos`, or a template that attaches them. |
| `plan_sandbox` | Read | `sandboxes:read` | Dry-run create_sandbox / create_sandbox_with_access: the same arguments and the same checks, and nothing is created, held or reserved. |
| `destroy_sandbox` | Sensitive write | `sandboxes:write` | Destroy a sandbox and settle its cost. |
| `run_command` | Sensitive write | `sandboxes:write` | Run a command and return buffered output. |
| `read_file` | Read | `sandboxes:read` | Read a file or list a directory at an absolute path. |
| `write_file` | Sensitive write | `sandboxes:write` | Write a file at an absolute path. |
| `make_directory` | Write | `sandboxes:write` | Create a directory (parents included) at an absolute path. |
| `remove_path` | Sensitive write | `sandboxes:write` | Remove a file or directory tree at an absolute path. |
| `sandbox_url` | Write | `sandboxes:read` + `sandboxes:write` | Resolve the provider's public URL for a port on the sandbox. |
| `list_processes` | Read | `sandboxes:read` | List the sandbox's tracked processes. |
| `process_status` | Read | `sandboxes:read` | Get a daemon process's current status by jobId. |
| `start_process` | Sensitive write | `sandboxes:write` | Start a detached daemon process inside the sandbox, optionally with an execution deadline. |
| `write_process_stdin` | Write | `sandboxes:write` | Write data to a process's stdin, optionally closing it. |
| `wait_process` | Read | `sandboxes:read` | Wait up to 20 seconds for a process to finish. |
| `kill_process` | Sensitive write | `sandboxes:write` | Kill a daemon process inside the sandbox. |

### Sandbox settings (5)

The org's sandbox placement settings, options (and the GPU catalog) and spend.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `sandboxes_get_settings` | Read | `sandboxes:read` | The org's sandbox placement settings, as GET /api/v1/sandboxes/settings answers them: `providerOrder` (empty inherits `actionsProviderOrder`) and `warmPool` (pre-warmed boxes per provider[:region] entry on the org's own key). |
| `sandboxes_update_settings` | Sensitive write | `sandboxes:write` | Change the org's sandbox placement settings; send at least one field. |
| `sandboxes_get_options` | Read | `sandboxes:read` | What the org can create sandboxes on, in the order its router tries them, as GET /api/v1/sandboxes/options answers it: `byok` (the org's BYOK routing: `only` means never use ComputeSDK's managed accounts; `modes` maps a provider to first (its key, then the managed account),… |
| `gpus_get_options` | Read | `sandboxes:read` | Pre-GA, for organizations on the GPU access list (403 gpu_not_enabled otherwise): the GPU catalog, as GET /api/v1/gpus/options answers it. |
| `sandboxes_get_costs` | Read | `sandboxes:read` | The org's sandbox spend, as GET /api/v1/sandboxes/costs answers it: `running` and `settled` counts and USD, `totalUsd`, and `byProvider` (each with its own `running` and `settled`). |

### Sandbox groups (3)

Several sandboxes created, read and released together.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `create_sandbox_group` | Write | `sandboxes:write` | Create `count` sandboxes together and get them back once they are all ready: use it when a batch should start working at the same moment. |
| `get_sandbox_group` | Read | `sandboxes:read` | A sandbox group: `state` (starting, ready, partial, failed, released), counts, and `sandboxes` (the ready ones it keeps, each usable with run_command and the other sandbox tools). |
| `release_sandbox_group` | Sensitive write | `sandboxes:write` | Stop a sandbox group and destroy every sandbox it started, the ready ones included. |

### Connections (1)

The model keys and subscriptions a sandbox can attach.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `list_sandbox_connections` | Read | `sandboxes:read` | List the model gateway connections and GitHub repositories available to wire into sandboxes and templates for this organization. |

### Templates (7)

Reusable sandbox templates, their builds and warm pools.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `list_sandbox_templates` | Read | `sandboxes:read` | List built-in platform starter templates (claude-code, codex, pi, hermes, openclaw, etc.) and this organization's custom sandbox templates, including their modules, connections, OCI cache status, and warm pool counts. |
| `get_sandbox_template` | Read | `sandboxes:read` | Fetch a single sandbox template (either an organization template or a built-in platform starter) by UUID or slug. |
| `create_sandbox_template` | Write | `sandboxes:write` | Create a reusable sandbox template (default size, image, modules, connections, setupScript, ports, env; vault secretNames require org admin). |
| `update_sandbox_template` | Write | `sandboxes:write` | Update a sandbox template by UUID or slug (org-shared templates require org admin/owner; members may update their own private templates). |
| `delete_sandbox_template` | Sensitive write | `sandboxes:write` | Permanently delete an organization sandbox template by UUID or slug (built-in platform starters cannot be deleted). |
| `build_sandbox_template` | Write | `sandboxes:write` | Trigger an asynchronous Stage-2 secret-free OCI cache build for a sandbox template (org-shared templates require org admin/owner; members may build their own private templates). |
| `set_template_warm_pool` | Sensitive write | `sandboxes:write` | Configure or disable a template's warm pool (org admin/owner only). |

### Agents on Sandboxes (13)

Run an agent harness (Claude Code, OpenCode, Pi, Codex, Hermes, …) on a sandbox, prompt it and read its replies: an agent on its own persistent sandbox (create_agent, prompt_agent, get_agent_replies, …), or any sandbox with a harness module, and fleets of them (prompt_sandbox, get_sandbox_replies, create_sandbox_fleet).

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `list_agent_model_sources` | Read | `sandboxes:read` | The model sources you may pick for a new agent sandbox's own agent and for the sub-boxes it starts: your saved Claude and ChatGPT subscriptions (yours only) and the org's gateways, each with the create_agent arguments that pick it. |
| `create_agent` | Write | `sandboxes:write` | Create an agent sandbox: a persistent sandbox running an agent (Claude Code, OpenCode, Pi, Hermes, …) you can hand work to and keep talking to, by the same rules as creating one on the dashboard. |
| `create_agent_with_access` | Sensitive write | `sandboxes:write` | create_agent, plus GitHub repositories (on the org's ComputeSDK GitHub App) cloned for the box's agent with tokens for just those repos. |
| `list_agents` | Read | `sandboxes:read` | The agent sandboxes you may use, newest first (yours, your teams', the org's), each with its page link and whether its agent takes prompts. |
| `get_agent` | Read | `sandboxes:read` | One agent sandbox: status, setup progress (running, ready, failed), public URLs and its page link. |
| `prompt_agent` | Write | `sandboxes:write` | Send a prompt to an agent sandbox's agent (Claude Code, OpenCode or Pi, each through its harness adapter): a turn starts on the sandbox and keeps running after this returns, with the box's own credentials and tools (it can start sub-boxes). |
| `get_agent_replies` | Read | `sandboxes:read` | An agent sandbox's conversation with its agent, newest turn first: each prompt, its state (queued, running, done, failed, interrupted), what the agent is doing while it runs, and its reply. |
| `destroy_agent` | Sensitive write | `sandboxes:write` | Destroy an agent: its sandbox's VM, its disk and every agent's data on it. |
| `pause_agent` | Write | `sandboxes:write` | Pause an agent's sandbox at its provider: files and apps are kept and compute stops until resume_agent (pause_sandbox refuses agents). |
| `resume_agent` | Write | `sandboxes:write` | Resume a paused agent: its apps start again with their files, and its compute bills again. |
| `prompt_sandbox` | Write | `sandboxes:write` | Send a prompt to the agent harness on a plain sandbox created with one of the modules claudecode, opencode, pi or codex (Claude Code, OpenCode, Pi or Codex): a turn starts on the sandbox and keeps running after this returns, with the sandbox's own credentials and tools. |
| `get_sandbox_replies` | Read | `sandboxes:read` | A plain sandbox's conversation with its agent harness, newest turn first: each prompt, its state (queued, running, done, failed, interrupted), what the agent is doing while it runs, and its reply. |
| `create_sandbox_fleet` | Write | `sandboxes:write` | Create a fleet of up to 50 promptable sandboxes in one call: `count` sandboxes from the same create_sandbox arguments, whose `modules` include an agent harness (claudecode, opencode, pi or codex), each with its own conversation. |

### Agent tasks (7)

Hand a coding task to an agent on a sandbox, follow it, answer it and collect its files.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `start_coding_tasks` | Write | `sandboxes:write` | Start coding tasks: each runs a coding agent (Claude Code, OpenCode, Codex, Antigravity or Pi) on its own fresh box against a GitHub repo and reports back; keys never leave the platform. |
| `list_coding_tasks` | Read | `sandboxes:read` | Coding tasks, newest first (started here, and by the agent sandboxes you may edit), with a count per state. |
| `get_coding_task` | Read | `sandboxes:read` | One coding task: state (queued, starting, running, then done, failed, canceled, needs_input = it asked a question, pr_open = its PR waits for review), its reply or question, and its PR. |
| `answer_coding_task` | Write | `sandboxes:write` | Answer a task's question (state needs_input): it resumes where it stopped, on a new box. |
| `revise_coding_task` | Write | `sandboxes:write` | Feedback on a task's open pull request (state pr_open): the same task pushes more commits to it. |
| `cancel_coding_task` | Sensitive write | `sandboxes:write` | Stop a coding task and delete its box. |
| `get_coding_task_files` | Read | `sandboxes:read` | A 10-minute link to the files a task handed back (a .tar.gz), or null when it handed back none. |

### Routing (8)

Each lane's router (Sandboxes, Agents, GPUs, Actions): strategy, custom order and routing rules.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `sandboxes_get_routing` | Read | `sandboxes:read` | The org's Sandboxes router, as GET /api/v1/sandboxes/routing answers it: `strategy` (auto, cheapest, custom, free), `custom` (saved order, traffic split, fallback strategy), `order` (the providers it walks for `size`), `managed`, `available`, `byok` (org-wide: BYOK-only and… |
| `sandboxes_update_routing` | Sensitive write | `sandboxes:write` | Change the org's Sandboxes router; send at least one field. |
| `actions_get_routing` | Read | `actions:read` | The org's Actions router, as GET /api/v1/actions/routing answers it: `strategy` (auto, cheapest, custom, free), `custom` (saved order, traffic split, fallback strategy), `order` (the providers it walks for `size`), `managed`, `available`, `byok` (org-wide: BYOK-only and each… |
| `actions_update_routing` | Sensitive write | `actions:write` | Change the org's Actions router; send at least one field. |
| `agents_get_routing` | Read | `sandboxes:read` | The org's Agents router, as GET /api/v1/agents/routing answers it: `strategy` (cheapest, custom), `custom` (saved order, traffic split, fallback strategy), `order` (the providers it walks for `size`), `managed`, `available`, `byok` (org-wide: BYOK-only and each provider's first… |
| `agents_update_routing` | Sensitive write | `sandboxes:write` | Change the org's Agents router; send at least one field. |
| `gpus_get_routing` | Read | `sandboxes:read` | The org's GPUs router, as GET /api/v1/gpus/routing answers it: `strategy` (cheapest, custom), `custom` (saved order, traffic split, fallback strategy), `order` (the providers it walks for `size`), `managed`, `available`, `byok` (org-wide: BYOK-only and each provider's first \|… |
| `gpus_update_routing` | Sensitive write | `sandboxes:write` | Change the org's GPUs router; send at least one field. |

### Provider keys (7)

The org's own provider keys (BYOK): status, verification, rates and concurrency.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `providers_list` | Read | `providers:read` | Every provider the org may bring its own key for, as GET /api/v1/providers answers it: per provider its `regions`, the stored `key` (verification `status` connected/unconfigured/error, masked `keyHint`, `lastCheckedAt`, `statusDetail` — never the key), and its rates: `rate`… |
| `providers_get` | Read | `providers:read` | One BYOK provider, as GET /api/v1/providers/{provider} answers it: its key's state and its `rate`, `customRate` and `platformRate`. |
| `providers_verify_key` | Sensitive write | `providers:write` | Test the org's stored key for a provider by placing a real sandbox with it (in every stored region for a region-keyed key), as POST /api/v1/providers/{provider}/verify does: a pass marks the key connected and routable for Actions and sandboxes (and act-capable when act comes… |
| `providers_remove_key` | Sensitive write | `providers:write` | Remove the org's stored key for a provider, as DELETE /api/v1/providers/{provider}/key does; Actions jobs and sandbox creates stop placing on it. |
| `providers_set_custom_rate` | Sensitive write | `providers:write` | Set the org's custom rate for a BYOK provider, as PUT /api/v1/providers/{provider}/rate does. |
| `providers_clear_custom_rate` | Sensitive write | `providers:write` | Remove the org's custom rate for a provider, as DELETE /api/v1/providers/{provider}/rate does: its sandbox costs are reported at the platform rate again. |
| `providers_set_concurrency_limit` | Sensitive write | `providers:write` | Set the most sandboxes the org runs on its own key for a provider at once, as PUT /api/v1/providers/{provider}/concurrency does; `maxConcurrent: null` removes the limit. |

### Actions (CI) (26, 25 over OAuth)

GitHub-style workflows run on the same router: repos, runs, logs, settings.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `actions_list_schedule` | Read | `actions:read` | Daily Actions workflow totals and previews in timeZone (IANA, default UTC), paginated past runs newest first (limit default 100, max 500; carry nextCursor as cursor), and upcoming UTC fires with occurrenceCount and up to 100 occurrences per schedule. |
| `actions_list_repos` | Read | `actions:read` | List the org's CI repos: every repo a connected GitHub installation grants (plus generic git remotes), whether or not it is enabled for runs, with its workflow file paths, poll state (pollIntervalSeconds, nextPollDueAt, lastPollSucceededAt, lastPollError), sync state, fork pull… |
| `actions_list_branches` | Read | `actions:read` | List one repo's refs: watched branches and open pull requests (watched: true), then refs with run history only, each with its run count and latest run. |
| `actions_list_workflows` | Read | `actions:read` | List the org's runnable workflows — the workflow files discovered on connected repos, with their dispatch inputs, declared schedules, per-workflow controls (providerOrder, snapshotCap) and latest run. |
| `actions_list_runs` | Read | `actions:read` | List the org's CI runs, newest first — the same 100-run window the dashboard feed shows. |
| `actions_list_run_days` | Read | `actions:read` | How many runs each local day holds, newest first — the index for reading older history one day at a time with the run list's `day`. |
| `actions_get_run` | Read | `actions:read` | Get a single CI run by id, including its jobs with steps, cache touches, and the tail of its streamed output. |
| `actions_get_job_logs` | Read | `actions:read` | Read a job's log. |
| `actions_list_job_artifacts` | Read | `actions:read` | List a job's artifacts: names, sizes, and expiry. |
| `actions_dispatch_workflow` | Write | `actions:write` | Dispatch a workflow run — the manual trigger. |
| `actions_cancel_run` | Sensitive write | `actions:write` | Cancel a live CI run. |
| `actions_rerun_run` | Write | `actions:write` | Re-run a finished CI run (same workflow, ref, and inputs). |
| `actions_archive_runs` | Sensitive write | `actions:write` | Archive up to 100 runs by id, or restore them with `archived: false`. |
| `actions_update_workflow` | Sensitive write | `actions:write` | Change one workflow's controls: turn it off or on (`enabled`), set the providers its runs are placed on (`providerOrder`, `provider` or `provider:region` ids, first preferred; null or [] inherits the org's order) and its snapshot cap (`snapshotCap`, a non-negative count; 0… |
| `actions_poll_repo` | Write | `actions:write` | Poll one repo now: fetch its refs, re-discover its workflow files and start the runs new commits call for — the Poll now button. |
| `actions_update_repo` | Sensitive write | `actions:write` | Change one repo's settings: `enabled` turns it on for runs (discovering its workflows, so runs start from the next push) or off (no new runs start from it); `forkPullRequests` lets pull requests from forks run, isolated and without the repo's secrets (public repos only);… |
| `actions_sync_repos` | Write | `actions:write` | Re-read the org's GitHub App installations from GitHub, so repos granted to the App after install show up (disabled until enabled), and answer each account's outcome and the org's repos. |
| `actions_list_providers` | Read | `actions:read` | Every provider Actions can place on, as GET /api/v1/actions/providers answers it: the effective `providerOrder`, and per provider its `regions`, `credential` (ambient, configured or not-configured), `actCapable`, `usable`, `position` in the order, and the stored key's… |
| `actions_get_settings` | Read | `actions:read` | The org's Actions placement settings, as GET /api/v1/actions/settings answers them: `providerOrder` (empty: the Actions router places), `warmPool` and `snapshotPool` (per provider[:region] entry), and `snapshotSummary` (which workflows cap snapshots and which hold live ones). |
| `actions_update_settings` | Sensitive write | `actions:write` | Change the org's Actions placement settings; send at least one field. |
| `actions_list_installations` | Read | `actions:read` | The org's GitHub App installations, as GET /api/v1/actions/installations answers them: each connected account (`account`, `accountType`), its `repoSelection` (all or selected), `repos` (granted and enabled counts), `suspended`/`suspendedAt`, `installedAt` and `configureUrl`… |
| `actions_get_install_link` | Read | `actions:read` | Where an owner/admin installs the GitHub App into another account, as GET /api/v1/actions/installations/install-url answers it: `url` is Settings → Actions, whose Install button a signed-in owner/admin presses (the signed install link is only ever minted for a signed-in user). |
| `actions_get_slack` | Read | `actions:read` | The org's Slack connection, as GET /api/v1/actions/slack answers it: `installed`, `teamName`, `channelId`/`channelName` (where run cards post), `notifyOn` (all or failure) and the daily `brief` (enabled, times, timeZone, categories). |
| `actions_get_slack_install_link` | Read | `actions:read` | Where an owner/admin connects a Slack workspace, as GET /api/v1/actions/slack/install-url answers it: `url` is the install route, which a signed-in owner/admin opens in their browser and which redirects to Slack. |
| `actions_list_vault` | Read | `vault:read` (API key only) | The vault's names and metadata, never a value, as GET /api/v1/vault answers them: the org's items, or with `repo` what that repo's workflows can reference (its own plus the org's it inherits, each with `source` and `overridesOrganization`). |
| `actions_get_run_state` | Read | `actions:read` | Everything about one run's configuration and placement, as GET /api/v1/actions/runs/{runId}/state answers it: conclusion, each job's placement and steps, and the context that decided how it ran — resolved runner image, container pin, cache keys touched, the names (never values)… |

### Benchmarks (31, 23 over OAuth)

Benchmark runs and results: the public proof of how providers compare.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `benchmarks_list` | Read | `benchmarks:read` | List the benchmarks this organization can read: its own, catalog benchmarks it's entitled to, and locked catalog entries marked locked:true with the category that unlocks them. |
| `benchmarks_list_runs` | Read | `benchmarks:read` | List runs of a benchmark, newest first — id, name, status, dates, sizing and owning org. |
| `benchmarks_get_results` | Read | `benchmarks:read` | Get benchmark results: runs with per-participant task overviews (counts, success rate = successCount/taskCount, latencyMs over successful tasks only — p50/p95/p99). |
| `benchmarks_get_run_results` | Read | `benchmarks:read` | Get one run's results: overall totals, per-participant task overviews and per-step overviews (counts, success rates, latencyMs p50/p95/p99 over successful work), and customMetrics: each custom metric's median overall (run-wide even with `participants`) and per participant. |
| `benchmarks_get_run_iterations` | Read | `benchmarks:read` | Get one run's per-iteration rows: every task (or step) execution with per-iteration latencyMs — where outlier tasks show up. |
| `benchmarks_get_reliability` | Read | `benchmarks:read` | Read a reliability benchmark — the same data as GET /api/v1/benchmarks/:slug/reliability. |
| `benchmarks_get_participant_logs` | Read | `benchmarks:read` | Read one participant's parsed worker logs for a run. |
| `benchmarks_get_participant_logos` | Read | `benchmarks:read` | Get the public logo URLs for benchmark participants by provider slug — the light and dark logomark SVG URLs on logos.computesdk.com, or null for a participant with no logo mapped. |
| `benchmarks_run_again` | Write | `benchmarks:write` (API key only) | Run the benchmark again using the latest code. |
| `benchmarks_get_run_again` | Read | `benchmarks:read` | Poll a benchmark run-again request by runAgainId and get the benchmark run ID once it is reported. |
| `benchmarks_list_exclusions` | Read | `benchmarks:read` | List the org's participant exclusions: windows `[start, end)` where one participant's results don't count. |
| `benchmarks_add_exclusion` | Write | `benchmarks:write` (API key only) | Stop counting a participant's results from `start` (inclusive) to `end` (exclusive), e.g. during a provider incident or a broken benchmark credential. |
| `benchmarks_remove_exclusion` | Sensitive write | `benchmarks:write` (API key only) | Remove one of the org's participant exclusions by id, so the participant's results in its window count again. |
| `benchmarks_set_archived` | Sensitive write | `benchmarks:write` (API key only) | Archive one of the org's benchmarks (`archived: true`) or restore it (`archived: false`). |
| `benchmarks_archive_runs` | Sensitive write | `benchmarks:write` (API key only) | Archive up to 100 of the org's benchmark runs by id, or restore them with `archived: false`. |
| `benchmarks_update` | Write | `benchmarks:write` (API key only) | Change one of the org's benchmarks: its `tagline` (up to 200 characters) and `description` (up to 4000), each cleared with null, and whether it is `muted` (a background benchmark, left out of shared feeds). |
| `benchmarks_pause` | Write | `benchmarks:write` (API key only) | Pause one of the org's reliability benchmarks: slots inside the window stop counting as expected or missed. |
| `benchmarks_resume` | Write | `benchmarks:write` (API key only) | Resume a paused reliability benchmark of the org: the open pause ends now (one that hasn't started is removed). |
| `benchmarks_get_run_again_state` | Read | `benchmarks:read` | Whether the org may run a daily benchmark again today (`available`, and `disabledReason` when not) and today's quota use (`quota.used` of `quota.limit` 1 per benchmark and UTC day, resetting at `quota.resetsAt`). |
| `benchmarks_list_org_runs` | Read | `benchmarks:read` | The org's run feed: the latest runs across every benchmark it can see, newest first, each with its benchmark, participants, submitter, status and progress. |
| `benchmarks_list_run_days` | Read | `benchmarks:read` | How many feed runs each local day holds, newest first: the run feed's timeline. |
| `benchmarks_list_runs_for_day` | Read | `benchmarks:read` | One page (150 runs) of a local day's feed runs, newest first. |
| `benchmarks_get_reliability_cards` | Read | `benchmarks:read` | A live card per reliability benchmark the org can see: trailing-24 h uptime, current status per participant, the check strip and the last check time, plus `mutedCount`. |
| `benchmarks_get_activity` | Read | `benchmarks:read` | Runs per UTC day over the last `days` days, zero-filled: the org dashboard's activity chart. |
| `benchmarks_get_matrix` | Read | `benchmarks:read` | A matrix index benchmark's newest dataset (the dashboard's results grid): the spec and the merged dataset of the newest non-archived run that uploaded one. |
| `benchmarks_get_model_index` | Read | `benchmarks:read` | A model-matrix index benchmark's newest results (models × gateways) from its newest non-archived run. 404 for other benchmarks. |
| `benchmarks_get_run_overview` | Read | `benchmarks:read` | One run's Overview as the dashboard shows it: status, progress, overall totals, custom-metric medians, and the participants ranked best first by `rankBy` at `stat`. rankBy defaults to the dashboard's choice (ranking.defaultRankBy); ranking.options lists what else it can be… |
| `benchmarks_get_run_timeline` | Read | `benchmarks:read` | One run over time: completed/succeeded/failed tasks per participant per `bucketMs` (default 10 s) and the workers' reported concurrency samples. |
| `benchmarks_get_run_task_results` | Read | `benchmarks:read` | One run's tasks in index buckets per worker (counts and latency p50/p95/max per bucket of `bucketSize` tasks) and its failed tasks with error codes (up to `failureLimit`). |
| `benchmarks_list_run_workers` | Read | `benchmarks:read` | Every worker of a run with its participant, status, task range, progress and artifacts (id, kind, name, contentType), as the Workers page lists them. |
| `benchmarks_read_artifact` | Read | `benchmarks:read` | A worker artifact's content as text: logs, JSON metrics and other text artifacts (a gzipped log comes back decompressed). |

### Billing (3, 0 over OAuth)

Prepaid credit: balance, ledger and top-ups.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `billing_get_balance` | Read | `billing:read` (API key only) | The org's prepaid credit: the spendable balance (already net of holds) and the outstanding holds reserved for running sandboxes and jobs on managed accounts. |
| `billing_list_ledger` | Read | `billing:read` (API key only) | The org's credit ledger, newest first: top-ups, holds, charges, releases, refunds, and grants. |
| `billing_create_topup` | Write | `billing:read` (API key only) | Start a Stripe checkout for a prepaid credit top-up and return its URL. |

### Organization (6, 0 over OAuth)

Members and invitations.

| Tool | Type | Permission | What it does |
|---|---|---|---|
| `org_list_members` | Read | `org:read` (API key only) | The org's members, oldest first: each with its member id, user id, name, email, role and when they joined. |
| `org_list_invitations` | Read | `org:admin` (API key only) | The org's pending, unexpired invitations, oldest first: each with its id, email, role, expiry, inviter and the link to accept it. |
| `org_invite_member` | Write | `org:admin` (API key only) | Invite someone to the org by email, as a member (the default) or an admin. |
| `org_update_member_role` | Write | `org:admin` (API key only) | Make a member an admin, or an admin a member. |
| `org_remove_member` | Sensitive write | `org:admin` (API key only) | Remove a member from the org. |
| `org_cancel_invitation` | Sensitive write | `org:admin` (API key only) | Cancel a pending invitation, so its link stops working. |

<!-- mcp-tools:end -->

### Errors and limits

- **Not signed in, or the token expired:** HTTP `401` with a `WWW-Authenticate: Bearer` challenge that points to `https://platform.computesdk.com/.well-known/oauth-protected-resource`. The assistant signs in again.
- **Missing permission:** the tool returns an error naming `insufficient_scope` and the permission it needs. Reconnect and approve it.
- **Not an owner or admin, not found, or bad input:** the tool returns an error with a plain-text reason. Nothing changes.
- **Confirmation:** tools that change org settings or remove things run in two steps. The first call changes nothing and returns `confirmationRequired: true` with a summary; a second call with `confirm: true` applies it.
- **Rate limit:** 240 requests per minute per connection. Past that, the server returns HTTP `429` with `{"error":"rate_limited"}`; wait and retry.
- **Long work:** sandboxes bill until destroyed or until they expire. CI runs report `status` and `conclusion`; check a run with `actions_get_run` instead of dispatching it again.

## Good to know

- **Sandbox visibility:** an assistant sees only sandboxes you created through a connected app. Other members' sandboxes, and ones made in the dashboard, return "Sandbox not found".
- **Billing:** sandboxes on managed accounts bill your org's prepaid credit while they run; sandboxes on your own provider keys are billed by that provider. Sandboxes expire on their own (30 minutes by default); destroying them sooner stops billing.
- **Preview URLs:** a server must listen on `0.0.0.0` and the exact port requested.
- **Response size:** assistant connections get compact results (for example, the newest runs and only their failing jobs). Ask for one run, or narrow with filters, for the full detail.
- **Missing permission:** if a tool answers `insufficient_scope`, the connection predates that permission. Disconnect and connect again to approve it.

## Data and privacy

Tool calls carry only what the assistant sends for that action, such as a command, a file, or a run id. Sandboxes run on third-party compute providers, and code running in a sandbox can reach the internet. See the [privacy policy](https://www.computesdk.com/privacy) for what ComputeSDK collects, how long it keeps it and your choices. Questions: [support](https://www.computesdk.com/support).
