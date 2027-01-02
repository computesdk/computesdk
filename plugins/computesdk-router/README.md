# ComputeSDK

Give your AI agent real cloud computers to work in. ComputeSDK connects your
agent (ChatGPT, Codex, Claude, Cursor, Devin or another MCP client) to your
ComputeSDK organization so it can create cloud sandboxes (Linux, macOS,
Windows, and GPU machines), run commands and long-running processes, read and
write files, and share a live preview URL for a server it starts. Sandboxes
can be paused and resumed with their files kept, extended, started in groups
that are ready together, or started from templates. AI coding agents such as
Claude Code, Codex, OpenCode and Pi can run on their own sandboxes while you
check back on their results.

Each sandbox is placed across sandbox providers (such as Tensorlake, E2B,
Daytona and Modal) by the ComputeSDK router, on ComputeSDK's managed accounts
or on your organization's own provider keys.

It also works with ComputeSDK Actions, so the agent can list your connected
repos and workflows, start a CI run, watch it, and read a failed step's logs.
It can show which provider keys your org has connected and read ComputeSDK
benchmark results.

## What you need

- A ComputeSDK account and organization at https://platform.computesdk.com.
- Sandboxes on managed accounts use your organization's prepaid credit;
  sandboxes on your own provider keys are billed by that provider. Provider
  keys are added in the ComputeSDK dashboard, not in chat.
- CI features need an org admin to connect repositories through the
  ComputeSDK GitHub App first.
- GPU sandboxes are pre-GA and need GPU access enabled for your organization.

## Install

In Claude Code (2.1.275 or later), install ComputeSDK from the
`computesdk/computesdk` marketplace in one step:

```
/plugin install computesdk-router --marketplace computesdk/computesdk
```

Or add the marketplace first, then install the plugin by its ID:

```
/plugin marketplace add computesdk/computesdk
/plugin install computesdk-router@computesdk
```

The skills then load as `/computesdk-router:get-started`,
`/computesdk-router:sandboxes` and so on.

In ChatGPT, open ComputeSDK from https://www.computesdk.com/chatgpt, then
install and connect it.

## Connecting

The plugin connects to one remote MCP server over HTTPS,
`https://platform.computesdk.com/mcp`, run by ComputeSDK. The first time it's
used, your agent opens a ComputeSDK OAuth sign-in in your browser: sign in,
pick the organization to use, and approve the permissions. Your client (such
as Claude Code) keeps the resulting OAuth token; the plugin itself stores no
API key or other credential, reads none from your environment, and sends none
in a header. Nothing is installed or run on your computer.

## What it sends, runs and fetches

- Sends: every action is a call to the ComputeSDK MCP server above, made on
  your behalf with the permissions you approved. A call carries what the
  agent passes to the tool, such as commands to run, file paths and file
  contents, prompts for coding agents, and repository, workflow or run names
  for CI. It goes only to `https://platform.computesdk.com/mcp`.
- Runs: commands, files, processes and coding agents run inside cloud
  sandboxes, never on your machine. Sandboxes run on third-party providers
  chosen by ComputeSDK's router or by you.
- Fetches: the agent gets back tool results from the same server, such as
  command output, file contents, process status, preview URLs, CI logs and
  benchmark results. Code running inside a sandbox can reach the internet.
- The agent can only see sandboxes you created through a connected app such as
  ChatGPT, Claude or Cursor, never other members' sandboxes or ones made in
  the dashboard.
- Provider API keys and vault secret values are never returned to the agent; it
  sees only whether a key is connected and a masked hint.
- The plugin contains no hooks, local servers or scripts; its skills are
  instructions that help the agent use the tools well.

## Try it

- "Build a small web app in a sandbox, start it, and give me a live preview URL."
- "Clone a public GitHub repo into a clean sandbox and run its tests."
- "Start a coding agent in a cloud sandbox on a long-running task, then check
  back on its results."

## Skills

- `get-started` — a first run: a hello-world web server in a sandbox and its
  live preview URL.
- `sandboxes` — quotes, create (Linux, macOS, Windows, GPU), commands, files,
  processes, preview URLs, pause/resume/extend, sandbox groups, templates,
  agents on sandboxes, and clean-up.
- `actions` — CI runs, logs, dispatch, cancel and re-run.
- `providers` — provider key status and rates. In Claude and other OAuth
  clients it can also verify or remove a key, set or clear a custom rate, and
  cap concurrency; in ChatGPT those five write tools are off, so manage them
  in the ComputeSDK dashboard.
- `benchmarks` — read benchmark results and reliability.

## Links

- Website: https://www.computesdk.com
- ComputeSDK in ChatGPT: https://www.computesdk.com/chatgpt
- Privacy policy: https://www.computesdk.com/privacy
- Terms of service: https://www.computesdk.com/terms
- Support: https://www.computesdk.com/support

Licensed under the MIT license: https://github.com/computesdk/computesdk/blob/main/LICENSE
