# Build an app with a live preview

Describe a web app; Claude writes the files; a ComputeSDK sandbox serves them at a preview URL. Type changes to iterate, and press Enter on an empty line to finish.

Full walkthrough: [docs/guides/agents/app-builder-live-preview.md](../../docs/guides/agents/app-builder-live-preview.md)

## Run

From the repository root (Node.js 22.19+, pnpm 9):

```bash
pnpm install
pnpm --filter @computesdk/cmd build && pnpm --filter daemond build && pnpm --filter computesdk build
cd examples/app-builder-live-preview
cp .env.example .env   # set COMPUTE_API_KEY and ANTHROPIC_API_KEY
pnpm start
```

Set `COMPUTE_PROVIDER` (for example `e2b`) to pin a provider. Leave it empty to use your saved router.
