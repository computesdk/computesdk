---
description: Build an agent with the Anthropic SDK tool runner that fixes a failing test inside a ComputeSDK sandbox.
---

# Fix a failing test with Claude

This guide builds an agent that is given a project with a failing test suite. It
runs the tests, reads the code, writes a fix and re-runs the tests until they
pass. Claude decides what to do; every file read, edit and command runs in a
sandbox.

Source: [`examples/claude-bug-fixer`](https://github.com/computesdk/computesdk/tree/main/examples/claude-bug-fixer)

## How it works

1. Create a sandbox and write a small Node.js project into it. `slugify()` has a
   real bug and three tests, two of which fail.
2. Give Claude four tools: `list_files`, `read_file`, `write_file` and
   `run_command`. Each tool runs against the sandbox.
3. The Anthropic SDK's tool runner loops: Claude calls tools, the SDK runs them
   and sends back the results, until Claude stops.
4. Run the tests once more outside the agent loop, print the fixed file and
   destroy the sandbox.

## Setup

Follow [Run any example](README.md#run-any-example) with
`examples/claude-bug-fixer`. The `.env` needs:

| Variable | Where to get it |
| --- | --- |
| `COMPUTE_API_KEY` | [ComputeSDK dashboard](https://platform.computesdk.com) → Settings → API keys |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com) |
| `COMPUTE_PROVIDER` | Optional, for example `e2b` |

The sandbox image needs Node.js 20 or later.

## Create the sandbox and seed the project

```typescript
const sandbox = await compute.instances.create({
  timeout: 15 * 60_000,
  label: 'claude-bug-fixer',
  ...(provider ? { providerOrder: [provider] } : {}),
});

await sandbox.runCommand(`mkdir -p ${WORKDIR}/src ${WORKDIR}/test`);
for (const [path, content] of Object.entries(PROJECT)) {
  await sandbox.filesystem.writeFile(`${WORKDIR}/${path}`, content);
}
```

`timeout` caps the sandbox's lifetime at 15 minutes, so a crashed script can't
leave it running for long. `label` makes the sandbox easy to find in the
dashboard.

The seeded bug is a classic: `input.toLowerCase().replace(' ', '-')` replaces
only the first space and keeps punctuation.

## Define sandbox tools

Each tool is a `betaZodTool` whose `run` function calls the sandbox. Zod
validates the model's input before `run` is called.

```typescript
const runCommand = betaZodTool({
  name: 'run_command',
  description: 'Run a shell command in the project root, for example `npm test`.',
  inputSchema: z.object({ command: z.string() }),
  run: async ({ command }) => {
    const r = await sandbox.runCommand(command, { cwd: WORKDIR, timeout: 120_000 });
    return truncate(`exit code: ${r.exitCode}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
  },
});
```

Return the exit code with the output. Claude uses it to tell a passing run from
a failing one. `truncate` caps each result at 10,000 characters so one noisy
command can't fill the context window.

`read_file` and `write_file` use `sandbox.filesystem.readFile()` and
`writeFile()` directly, which avoids shell quoting problems.

## Run the agent loop

```typescript
const runner = client.beta.messages.toolRunner({
  model: 'claude-opus-5-5',
  max_tokens: 16000,
  output_config: { effort: 'high' },
  max_iterations: 25,
  betas: ['server-side-fallback-2026-07-01'],
  fallbacks: 'default',
  tools: [listFiles, readFile, writeFile, runCommand],
  system:
    'You are fixing a bug in a Node.js project. Run the tests, read the failing code, ' +
    'fix the implementation (not the tests), and re-run the tests until they all pass. ' +
    'Finish with a two-sentence summary of the root cause and the fix.',
  messages: [{ role: 'user', content: 'The test suite is failing. Please fix it.' }],
});

for await (const message of runner) {
  for (const block of message.content) {
    if (block.type === 'text' && block.text.trim()) console.log(`\nClaude: ${block.text}`);
  }
}
```

- `max_iterations` caps the loop, so a confused agent stops instead of spending
  tokens indefinitely.
- `effort: 'high'` suits a multi-step coding task.
- `fallbacks: 'default'` retries a request that a safety classifier declines on
  another model, inside the same call.
- Iterating the runner prints Claude's commentary as it works. Use
  `await runner.runUntilDone()` if you only want the final message.

## Verify, then clean up

```typescript
const verify = await sandbox.runCommand('npm test', { cwd: WORKDIR, timeout: 120_000 });
console.log(`\nFinal test run: ${verify.exitCode === 0 ? 'PASS' : 'FAIL'}`);
// ...
} finally {
  await sandbox.destroy();
}
```

Don't take the agent's word for success. The script re-runs the suite itself
and exits non-zero if it still fails, so you can use it in CI.

## Run it

```bash
pnpm start
```

The output shows each command and edit as it happens, then Claude's summary,
`Final test run: PASS` and the fixed `src/slugify.js`.

## Adapt it

- **Your own repo:** replace the seeded project with
  `git clone --depth 1 <url> $HOME/workspace/repo` and point `WORKDIR` at it.
- **Write the fix back:** read the changed files, or `git diff` output, from
  the sandbox and apply them locally or open a pull request.
- **Many bugs in parallel:** create one sandbox per issue with
  `Promise.all`. Each agent works in isolation, and the router can spread them
  across providers.
