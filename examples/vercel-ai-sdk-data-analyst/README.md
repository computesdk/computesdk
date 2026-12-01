# Analyze data with the Vercel AI SDK

A Vercel AI SDK agent answers questions about a CSV by writing Python scripts and running them in a ComputeSDK sandbox. Pass your own question with `pnpm start "..."`.

Full walkthrough: [docs/guides/agents/vercel-ai-sdk-data-analyst.md](../../docs/guides/agents/vercel-ai-sdk-data-analyst.md)

## Run

From the repository root (Node.js 22.19+, pnpm 9):

```bash
pnpm install
pnpm --filter @computesdk/cmd build && pnpm --filter daemond build && pnpm --filter computesdk build
cd examples/vercel-ai-sdk-data-analyst
cp .env.example .env   # set COMPUTE_API_KEY and ANTHROPIC_API_KEY
pnpm start
```

Set `COMPUTE_PROVIDER` (for example `e2b`) to pin a provider. Leave it empty to use your saved router.
