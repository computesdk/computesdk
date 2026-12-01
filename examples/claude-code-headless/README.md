# Run Claude Code headlessly

Installs the Claude Code CLI in a ComputeSDK sandbox, runs it in the background with full permissions inside the sandbox, and streams its events to your terminal. Pass your own task with `pnpm start "..."`.

Full walkthrough: [docs/guides/agents/claude-code-headless.md](../../docs/guides/agents/claude-code-headless.md)

## Run

From the repository root (Node.js 22.19+, pnpm 9):

```bash
pnpm install
pnpm --filter @computesdk/cmd build && pnpm --filter daemond build && pnpm --filter computesdk build
cd examples/claude-code-headless
cp .env.example .env   # set COMPUTE_API_KEY and ANTHROPIC_API_KEY
pnpm start
```

Set `COMPUTE_PROVIDER` (for example `e2b`) to pin a provider. Leave it empty to use your saved router.
