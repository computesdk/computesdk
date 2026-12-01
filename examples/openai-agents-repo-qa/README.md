# Answer questions about a repo with the OpenAI Agents SDK

Clones a GitHub repository into a ComputeSDK sandbox and uses the sandbox as an OpenAI Agents SDK shell tool. Usage: `pnpm start owner/name "question"`.

Full walkthrough: [docs/guides/agents/openai-agents-repo-qa.md](../../docs/guides/agents/openai-agents-repo-qa.md)

## Run

From the repository root (Node.js 22.19+, pnpm 9):

```bash
pnpm install
pnpm --filter @computesdk/cmd build && pnpm --filter daemond build && pnpm --filter computesdk build
cd examples/openai-agents-repo-qa
cp .env.example .env   # set COMPUTE_API_KEY and OPENAI_API_KEY
pnpm start
```

Set `COMPUTE_PROVIDER` (for example `e2b`) to pin a provider. Leave it empty to use your saved router.
