---
description: Runnable guides for running AI agents, coding agents and generated apps in ComputeSDK sandboxes.
---

# Agent guides

Each guide builds a working agent from one TypeScript file in the
[`examples/`](https://github.com/computesdk/computesdk/tree/main/examples) folder
of the ComputeSDK repository. The model runs where you call it; every command,
file write and server it starts runs inside a sandbox.

Every example uses `compute.instances.create()`, so it runs on whichever provider
your router picks. Set `COMPUTE_PROVIDER` to pin one, such as `e2b`, `daytona`
or `modal`.

| Guide | Framework | What it builds |
| --- | --- | --- |
| [Fix a failing test with Claude](claude-bug-fixer.md) | Anthropic SDK tool runner | An agent that runs tests, edits code and re-runs until the suite passes |
| [Analyze data with the Vercel AI SDK](vercel-ai-sdk-data-analyst.md) | Vercel AI SDK | A data analyst that writes and runs Python against a CSV |
| [Answer questions about a repo with the OpenAI Agents SDK](openai-agents-repo-qa.md) | OpenAI Agents SDK | An agent whose shell tool is a sandbox with a cloned GitHub repo |
| [Run Claude Code headlessly](claude-code-headless.md) | Claude Code CLI | Claude Code in a sandbox with full permissions, streamed to your terminal |
| [Build an app with a live preview](app-builder-live-preview.md) | Anthropic SDK structured outputs | A prompt-to-app builder that serves the result at a shareable URL |

## Run any example

The examples live in the ComputeSDK monorepo and use the workspace build of
`computesdk`. You need Node.js 22.19 or later and pnpm 9.

```bash
git clone https://github.com/computesdk/computesdk.git
cd computesdk
pnpm install
pnpm --filter @computesdk/cmd build && pnpm --filter daemond build && pnpm --filter computesdk build

cd examples/<example-name>
cp .env.example .env   # add your keys
pnpm start
```

Each `.env` needs a `COMPUTE_API_KEY` from **Settings → API keys** in the
[dashboard](https://platform.computesdk.com), plus the model provider key that
the guide names.

To use an example in your own project instead, install `computesdk` and the
packages in the example's `package.json`, then copy its `src/index.ts`.

## What these examples share

- **One sandbox per run.** Each example creates a sandbox, and its `finally`
  block destroys the sandbox even when the agent fails. Closing your terminal
  does not stop billing, so keep that cleanup in your own code.
- **Tools are thin wrappers.** A tool turns a model's request into
  `sandbox.runCommand()` or `sandbox.filesystem` calls and returns the output as
  text. Output is truncated before it goes back to the model.
- **Check the result yourself.** Where the agent claims success, the example
  runs the tests again itself rather than trusting the model's summary.
- **Default images vary.** Examples check for the runtime they need (`node`,
  `python3`, `git`) and fail with a clear message. If your provider's default
  image lacks one, pass `image` or `templateId` to `compute.instances.create()`.
- **Work under `$HOME`.** Some providers run commands as root, others (E2B)
  as an unprivileged user who can't create `/workspace`. Each example reads
  `$HOME` once and keeps its files under `$HOME/workspace`.
