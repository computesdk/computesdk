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

## Connecting

The plugin connects to one remote MCP server, `https://platform.computesdk.com/mcp`.
The first time it's used, your agent opens a ComputeSDK sign-in in your
browser: sign in, pick the organization to use, and approve the permissions.
Nothing is installed or run on your computer, and no API key is stored in the
plugin.

In ChatGPT, open ComputeSDK from https://www.computesdk.com/chatgpt, then
install and connect it.

## What it does with your data

- Every action is a call to the ComputeSDK MCP server above, made on your
  behalf with the permissions you approved. Commands, files and processes run
  inside cloud sandboxes, never on your machine.
- Sandboxes run on third-party providers chosen by ComputeSDK's router or by
  you. Code running inside a sandbox can reach the internet.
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
- `providers` — provider key status and rates.
- `benchmarks` — read benchmark results and reliability.

## Links

- Website: https://www.computesdk.com
- ComputeSDK in ChatGPT: https://www.computesdk.com/chatgpt
- Privacy policy: https://www.computesdk.com/privacy
- Terms of service: https://www.computesdk.com/terms
- Support: https://www.computesdk.com/support

Licensed under the MIT license.
