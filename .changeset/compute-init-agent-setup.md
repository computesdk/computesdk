---
"@computesdk/cli": minor
---

Add `compute init`: one command that sets ComputeSDK up for the agents on this machine. It signs in with the device flow (or reuses a stored login or `COMPUTE_API_KEY`), detects Claude Code, Codex, Cursor and Factory Droid and adds the ComputeSDK MCP server to each (through `claude mcp add` / `droid mcp add`, or a merge into Cursor's `mcp.json` and Codex's `config.toml` that touches only the `computesdk` entry), and installs the `sandbox-router`, `compute-sandboxes-cli` and `compute-actions-cli` skills. Agents can run it too: `--yes`, `--client`, `--scope user|project`, `--auth oauth|api-key`, `--no-login` / `--no-mcp` / `--no-skills`, `--dry-run` and `--json`. With `--json` it never prompts; a sign-in it can't finish alone answers `auth.status: "pending"` with the URL and code, and `compute init --json --wait` completes it.
