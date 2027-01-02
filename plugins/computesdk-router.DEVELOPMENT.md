# ComputeSDK plugin (`computesdk-router`) — development notes

Maintainer notes for `plugins/computesdk-router/` (kept outside the plugin folder so the directory scan does not ship them). The user-facing description is that folder's `README.md` (Claude's directory uses it as the listing). This file is for maintainers.

Naming: the listing name is **ComputeSDK** (`extensions.com.openai.interface.displayName`, the README H1). The package ID stays `computesdk-router` in every manifest, so existing install commands (`computesdk-router@computesdk`) and skill prefixes (`/computesdk-router:sandboxes`) keep working. Don't rename it.

A developer tool for running code in any sandbox provider, routing each
sandbox and CI job across providers. This directory is the **plugin package**,
in both the ChatGPT Agent Plugins layout and the Claude Code plugin layout:
manifests, MCP server mappings, skills, and assets. The MCP server itself
lives in the platform and serves `https://platform.computesdk.com/mcp`;
clients authenticate to it via OAuth discovery — nothing to configure
client-side.

## Contents

- `plugin.json` — Agent Plugins manifest (`computesdk-router`), with the
  `com.openai.interface` block ChatGPT reads for the directory listing,
  `com.openai.onboardingSkill` → `./skills/get-started/SKILL.md`, and
  `com.openai.apps` → `./.app.json`, which maps the registered
  connector ID (`plugin_asdk_app…`) for developer-mode and workspace
  installs. The public submission ZIP drops `apps` and `.app.json` (see
  [ChatGPT submission ZIP](#chatgpt-submission-zip)).
- `mcp.json` — maps the plugin to the platform MCP server
  (`streamable-http`, Agent Plugins schema). No `headers` — auth comes
  from OAuth.
- `.claude-plugin/plugin.json` — Claude Code manifest (name, description,
  version, author). Only the manifest lives under `.claude-plugin/`; the
  root `plugin.json` stays the ChatGPT/Agent Plugins manifest.
- `.mcp.json` — the same MCP server mapping in Claude's schema
  (`type: "http"`). Both `mcp.json` and `.mcp.json` exist on purpose:
  each client reads only its own file.
- `skills/get-started/` — the onboarding skill ChatGPT runs after install:
  a hello-world web server in a small sandbox and its live preview URL
  (`sandbox_url`), the plugin's first successful use.
- `skills/sandboxes/` — workflow skill teaching the model the tool surface:
  quotes and dry runs, create (Linux, macOS, Windows, `gpuClass`),
  retries (`idempotencyKey`, `409 sandbox_create_unresolved`,
  `setupStatus: "bootstrapping"`), `no_provider_fits`, one-off pinning
  versus org routing, pause/resume/extend, sandbox groups, templates, and
  agents (`create_agent`, `prompt_agent`, `get_agent_replies`, …).
  Tool names follow the platform's `docs/mcp-tools.md`; re-check them
  there when the platform renames or adds tools.
- `skills/actions/` — workflow skill for the Actions (CI) tools: list
  repos/workflows/runs, tail job logs, dispatch, cancel, re-run.
- `skills/providers/` — BYOK provider keys, status and rates (no key values
  ever pass through chat). Its "in ChatGPT these write tools aren't
  available" note follows the platform's `CHATGPT_HIDDEN_TOOLS`
  (`lib/mcp/chatgpt-client.ts`, benchmarks-platform#1578), which hides the
  five provider-key, rate and concurrency writes from ChatGPT clients only;
  update the note if that list changes.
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
the plugin name: `/computesdk-router:get-started`, `/computesdk-router:sandboxes`,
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
- **Public submission**: build the ZIP with the script below and upload
  it in the developer portal (Upload new or existing plugin → ZIP).
  Required by the submission rules:
  - Five positive and three negative test cases and a demo-recording
    URL — kept in `plugins/computesdk-router.chatgpt-release.json` and
    merged into the ZIP's `plugin.json` as `com.openai.review`.
  - Release notes and countries — the same file's `publication`.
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

## ChatGPT submission ZIP

`scripts/build-chatgpt-plugin-zip.mjs` builds the public-directory ZIP from
this folder and `plugins/computesdk-router.chatgpt-release.json`:

```sh
node scripts/build-chatgpt-plugin-zip.mjs --out /tmp/computesdk-router-0.3.0.zip
node scripts/build-chatgpt-plugin-zip.mjs --check   # validate only, write nothing
```

Without `--out` it writes `computesdk-router-<version>.zip` to the OS temp
directory. Never commit the ZIP. The script:

- ships only `plugin.json`, `mcp.json`, `skills/**` and `assets/**`. It never
  ships `.app.json`, `.mcp.json`, `.claude-plugin/`, `.cursor-plugin/`,
  `.devin-plugin/`, this file, or any dotfile;
- removes `extensions.com.openai.apps` (OpenAI rejects ZIPs with `apps` or
  `.app.json`), every non-OpenAI extension namespace (`ai.capy`), and an
  empty `interface.screenshots`;
- merges `review` (5 positive and 3 negative test cases, the demo recording
  URL, `commerce: false`) and `publication` (release notes, countries) from
  the release file into `extensions.com.openai`;
- merges the release file's `mcpServerExtensions` (the OAuth settings OpenAI
  requires on the server in every ZIP: `auth.type: "oauth"`, the platform's
  authorize and token endpoints, and `client.mode: "cimd"`) into the ZIP's
  `mcp.json`. The mode is `cimd` because live ChatGPT connections sign in
  with a Client ID Metadata Document (`https://chatgpt.com/oauth/client.json`),
  not DCR. Keep it `cimd` with only `mode` in `client` and no
  `registrationUrl`: a different mode would change the saved MCP auth
  config and could make existing users re-authenticate. The repo's
  `mcp.json` stays schema-valid because the Agent Plugins 1.0.0 MCP schema
  allows no extra keys on a server;
- fails on anything OpenAI's submission limits refuse: `displayName` or
  `shortDescription` over 30 characters, more than 3 or duplicate
  `defaultPrompt` entries, one over 128 characters or with an `@` mention,
  more than 25 keywords, missing listing URLs, non-square icons, a missing
  onboarding skill, the wrong number of test cases, a skill without a
  name and description, or a skill that names an image file;
- writes a deterministic ZIP (sorted entries, fixed timestamps), so two
  builds of the same tree are byte-identical.

For each release: bump `version` in every manifest (`plugin.json`,
`.claude-plugin/plugin.json`, `.cursor-plugin/plugin.json`, the root
`.claude-plugin/marketplace.json`), update `publication.release_notes`,
refresh `review.demo_recording_url` when the flows it shows change, then
build, check the printed file list, and upload.

## Follow-ups

- Panel UI: not in v1. The platform `/mcp` is tools-only; adding an MCP
  Apps resource (`resources/read` + `_meta.ui.resourceUri`) to it would
  enable a sidebar sandboxes panel.
