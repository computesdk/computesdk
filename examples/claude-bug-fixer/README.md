# Fix a failing test with Claude

Claude, driven by the Anthropic SDK tool runner, runs a failing test suite, edits the code and re-runs the tests until they pass. Every command and edit runs in a ComputeSDK sandbox.

Full walkthrough: [docs/guides/agents/claude-bug-fixer.md](../../docs/guides/agents/claude-bug-fixer.md)

## Run

From the repository root (Node.js 22.19+, pnpm 9):

```bash
pnpm install
pnpm --filter @computesdk/cmd build && pnpm --filter daemond build && pnpm --filter computesdk build
cd examples/claude-bug-fixer
cp .env.example .env   # set COMPUTE_API_KEY and ANTHROPIC_API_KEY
pnpm start
```

Set `COMPUTE_PROVIDER` (for example `e2b`) to pin a provider. Leave it empty to use your saved router.
