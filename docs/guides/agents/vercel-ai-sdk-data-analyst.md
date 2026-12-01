---
description: Build a Vercel AI SDK agent that answers questions about a CSV by writing and running Python in a ComputeSDK sandbox.
---

# Analyze data with the Vercel AI SDK

This guide builds a data analyst agent with the
[Vercel AI SDK](https://ai-sdk.dev). It has one tool, `run_python`. The model
writes a script, the sandbox runs it, and the output comes back until the model
can answer. Generated code never runs on your machine.

Source: [`examples/vercel-ai-sdk-data-analyst`](https://github.com/computesdk/computesdk/tree/main/examples/vercel-ai-sdk-data-analyst)

## How it works

1. Create a sandbox and upload `sales.csv`: twelve months of sales by region and
   product, with a planted growth trend and a planted outage.
2. Define `run_python`, which writes the model's script to the sandbox and runs
   it with `python3`.
3. Call `generateText` with a step limit. The AI SDK runs the tool loop.
4. Print the final report and destroy the sandbox.

## Setup

Follow [Run any example](README.md#run-any-example) with
`examples/vercel-ai-sdk-data-analyst`. The `.env` needs:

| Variable | Where to get it |
| --- | --- |
| `COMPUTE_API_KEY` | [ComputeSDK dashboard](https://platform.computesdk.com) → Settings → API keys |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com) |
| `COMPUTE_PROVIDER` | Optional, for example `modal` |

The sandbox image needs `python3`. The example uses only the standard library,
so no `pip install` is required.

## Upload the data

```typescript
await sandbox.runCommand('mkdir -p /workspace');
await sandbox.filesystem.writeFile(DATA_PATH, buildCsv());
```

`buildCsv()` generates the dataset in TypeScript so the example has no input
files. To use your own data, read a local file with `fs.readFileSync` and write
it to the same path. The files API takes up to about 4 MB per request.

## Define the Python tool

```typescript
const runPython = tool({
  description:
    `Run a Python 3 script in the sandbox and return stdout and stderr. ` +
    `Only the standard library is available (csv, statistics, collections, json). ` +
    `The dataset is at ${DATA_PATH}. Print everything you need to see.`,
  inputSchema: z.object({ code: z.string().describe('A complete Python 3 script') }),
  execute: async ({ code }) => {
    await sandbox.filesystem.writeFile('/workspace/analysis.py', code);
    const r = await sandbox.runCommand('python3 analysis.py', { cwd: '/workspace', timeout: 60_000 });
    return truncate(`exit code: ${r.exitCode}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
  },
});
```

The script is written to a file instead of passed as `python3 -c "..."`, so
quotes and newlines in generated code can't break the command. The description
says which libraries exist, so the model doesn't reach for pandas and fail.

## Run the agent

```typescript
const result = await generateText({
  model: anthropic('claude-opus-5-5'),
  tools: { run_python: runPython },
  stopWhen: isStepCount(12),
  instructions:
    'You are a careful data analyst. Inspect the data before drawing conclusions, ' +
    'compute every number you report with run_python, and answer in a short report with the key figures.',
  prompt: QUESTION,
  onStepFinish: (step) => {
    for (const call of step.toolCalls) {
      const code = (call.input as { code?: string }).code ?? '';
      console.log(`\n▶ ${call.toolName} (${code.split('\n').length} lines of Python)`);
    }
  },
});
```

`stopWhen: isStepCount(12)` is what turns `generateText` into an agent loop.
Without it, the call stops after the first tool call. `onStepFinish` logs each
script as it runs.

To use another model, swap the provider package, for example `openai(...)`
from `@ai-sdk/openai`. The sandbox code doesn't change.

## Run it

```bash
pnpm start
pnpm start "What share of revenue comes from enterprise in each region?"
```

Expect a few `▶ run_python` lines, then a report. It should name `west` as the
fastest-growing region, `pro` as the product behind it, and flag September in
`south` as an anomaly.

## Adapt it

- **Charts:** install matplotlib with `pip install` at startup, save a PNG and
  read it back. Text files come back through `sandbox.filesystem.readFile()`;
  for binary output, have the script print it as base64.
- **Streaming UI:** swap `generateText` for `streamText` and return
  `result.toUIMessageStreamResponse()` from a Next.js route. The tool is
  unchanged.
- **Keep state between questions:** keep the sandbox alive, store
  `sandbox.sandboxId`, and reconnect with `compute.instances.getById()` on the
  next request.
