# ComputeSDK Router — development notes

Maintainer notes for `plugins/computesdk-router/` (kept outside the plugin folder so the directory scan does not ship them). The user-facing description is that folder's `README.md` (Claude's directory uses it as the listing). This file is for maintainers.

A developer tool for running code in any sandbox provider, routing each
sandbox and CI job across providers. This directory is the **plugin package**,
in both the ChatGPT Agent Plugins layout and the Claude Code plugin layout:
manifests, MCP server mappings, skills, and assets. The MCP server itself
lives in the platform and serves `https://platform.computesdk.com/mcp`;
clients authenticate to it via OAuth discovery — nothing to configure
client-side.

## Contents

- `plugin.json` — Agent Plugins manifest (`computesdk-router`), with the
  `com.openai.interface` block ChatGPT reads for the directory listing
  and `com.openai.apps` → `./.app.json`, which maps the registered
  connector ID (`plugin_asdk_app…`).
- `mcp.json` — maps the plugin to the platform MCP server
  (`streamable-http`, Agent Plugins schema). No `headers` — auth comes
  from OAuth.
- `.claude-plugin/plugin.json` — Claude Code manifest (name, description,
  version, author). Only the manifest lives under `.claude-plugin/`; the
  root `plugin.json` stays the ChatGPT/Agent Plugins manifest.
- `.mcp.json` — the same MCP server mapping in Claude's schema
  (`type: "http"`). Both `mcp.json` and `.mcp.json` exist on purpose:
  each client reads only its own file.
- `skills/sandboxes/` — workflow skill teaching the model the tool surface.
- `skills/actions/` — workflow skill for the Actions (CI) tools: list
  repos/workflows/runs, tail job logs, dispatch, cancel, re-run.
- `skills/providers/` — BYOK provider keys, status and rates (no key values
  ever pass through chat).
- `skills/benchmarks/` — read-only benchmark results and reliability.
- Standalone SDK code-generation guidance lives in the root [skills catalog](../skills/README.md). Keep it outside the plugin package because the Claude directory treats examples that read API keys from the environment as credential reads (MCP_FORWARDS_CREDENTIAL_ENV).
- `assets/` — `icon.png` (64px composer icon), `logo.png` and `logo-dark.png`
  (320px). Final art; no screenshots (the plugin ships no UI).

## Local install (development)

Register the plugin in your personal marketplace file,
`~/.agents/plugins/marketplace.json` (for a repo marketplace, use
`$REPO_ROOT/.agents/plugins/marketplace.json` and keep plugins under
`$REPO_ROOT/plugins/`):

```json
{
  "name": "local-plugins",
  "plugins": [
    {
      "name": "computesdk-router",
      "source": { "source": "local", "path": "./plugins/computesdk-router" },
      "policy": { "installation": "AVAILABLE", "authentication": "ON_INSTALL" },
      "category": "Developer Tools"
    }
  ]
}
```

`source.path` is `./`-prefixed relative to the marketplace root. Then
restart the ChatGPT desktop app, open the Plugins Directory, choose your
marketplace, and install.

## Testing in ChatGPT developer mode

1. Enable developer mode in ChatGPT → Settings → Security and login →
   Developer mode.
2. Go to `chatgpt.com/plugins`, click **+**, choose **Create MCP App**,
   and register the server at `https://platform.computesdk.com/mcp`.
   Complete the OAuth sign-in (pick the ComputeSDK org to bill).
3. Copy the connection's technical ID — `plugin_asdk_app…` — from the
   browser URL after ChatGPT creates it.
4. Give the ID to `@plugin-creator` (Work mode) or `$plugin-creator`
   (Codex): it wires the registered server into this package via
   `extensions.com.openai.apps` → `./.app.json` and can create a personal
   marketplace entry for testing. Don't hand-edit the app mapping.
5. In a chat with the connector enabled, exercise the flow: create →
   write_file → run_command → sandbox_url → destroy.

## Claude Code

The same directory also loads as a Claude Code plugin. Validate and run it
locally:

Or install it from this repo's marketplace
(`/plugin marketplace add computesdk/computesdk`, then
`/plugin install computesdk-router@computesdk`).

```sh
claude plugin validate ./plugins/computesdk-router
claude --plugin-dir ./plugins/computesdk-router
```

Claude reads `.claude-plugin/plugin.json` for the manifest and `.mcp.json`
for the server (`type: "http"`, Claude's name for streamable HTTP). The
`skills/*/SKILL.md` files load unchanged as plugin skills, prefixed with
the plugin name: `/computesdk-router:sandboxes`,
`/computesdk-router:actions`, `/computesdk-router:providers`,
`/computesdk-router:benchmarks`.

Auth is the same platform OAuth flow ChatGPT uses: on first MCP use
Claude follows the RFC 9728 challenge, registers itself via DCR, and opens
the browser to authorize — pick the ComputeSDK org to bill. Claude Code's
OAuth callback is a loopback (`localhost`) redirect, which the platform
already allows for public clients; hosted Claude surfaces (claude.ai,
Cowork) register `https://claude.ai/api/mcp/auth_callback`, which is in
the platform's default DCR redirect allowlist.

## Cursor and Grok Bot

The same directory is also a Cursor Plugin. Grok Bot runs on Cursor and
installs apps from the Cursor Marketplace, so one Cursor listing covers both.

- `.cursor-plugin/plugin.json` — Cursor manifest (name, version, `logo`
  → `assets/logo.png`). `mcpServers` points at `./.mcp.json`
  (`type: "http"`), the form Cursor's own plugins use.
- `/.cursor-plugin/marketplace.json` at the repo root lists this plugin
  with `source: "plugins/computesdk-router"`; Cursor requires it for a
  plugin that is not at the repo root.
- The root `plugin.json` follows the Agent Plugins schema, which allows no
  `logo` field; the logo lives only in the Cursor manifest.

Local test: symlink the folder into `~/.cursor/plugins/local/` and sign in
to Cursor, or add this repo as a marketplace with the Cursor CLI
(`agent plugin marketplace add computesdk/computesdk`) and install the
plugin. `agent --plugin-dir ./plugins/computesdk-router` loads the skills
but not the MCP server: the CLI reads MCP servers only from `mcp.json`
files, so for a CLI test add the server to `.cursor/mcp.json` and run
`agent mcp enable computesdk`.

Auth is the same platform OAuth flow. Cursor registers by DCR as a public
client with two redirect URIs: `https://www.cursor.com/agents/mcp/oauth/callback`
(web, Cursor Agents; in the platform's DCR allowlist) and
`http://localhost:8787/callback` (desktop; loopback is allowed for public
clients).

Publish: submit `https://github.com/computesdk/computesdk` at
https://cursor.com/marketplace/publish. Cursor reviews every listing and
every update by hand, so bump the version in all manifests on each change.

## Publishing

- **Workspace**: publish the plugin to your ChatGPT workspace from the
  plugin settings once the connector ID is wired in — workspace users get
  it without developer mode.
- **Public submission**: submit through the developer portal (Upload new
  or existing plugin → ZIP). Required by the submission rules:
  - Five positive test cases (scenario, user prompt, expected tools,
    expected result) and three negative test cases (where the plugin
    should refuse, clarify, or fall back safely) — the create/run/url/
    destroy flows above are the obvious positives.
  - A demo-recording URL showing the main use cases.
  - `privacyPolicyURL`, `termsOfServiceURL`, `websiteURL`, and a support
    URL on live pages (coordinate with the dotcom site; the privacy
    policy must cover data collected, purposes, recipients, and
    retention).
  - Domain verification: a `/.well-known/openai-apps-challenge` token
    hosted on the MCP host.
  - Every MCP tool must set `readOnlyHint`, `openWorldHint`, and
    `destructiveHint` with a justification each — enforced server-side
    on the platform `/mcp`.
  - Real icon/logo assets (the files in `assets/` are final).
    Screenshots only if the plugin ships UI (not in v1).

## Follow-ups

- Panel UI: not in v1. The platform `/mcp` is tools-only; adding an MCP
  Apps resource (`resources/read` + `_meta.ui.resourceUri`) to it would
  enable a sidebar sandboxes panel.
