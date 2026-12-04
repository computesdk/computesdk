---
description: Use a ComputeSDK sandbox as the shell for an OpenAI Agents SDK agent that explores a GitHub repository.
---

# Answer questions about a repo with the OpenAI Agents SDK

This guide clones a GitHub repository into a sandbox and plugs the sandbox in as
the shell of an [OpenAI Agents SDK](https://openai.github.io/openai-agents-js/)
agent. The agent explores with `grep`, `find`, `cat` and `git log`, then answers
with file and line references.

Source: [`examples/openai-agents-repo-qa`](https://github.com/computesdk/computesdk/tree/main/examples/openai-agents-repo-qa)

## How it works

1. Create a sandbox and `git clone` the repository into it.
2. Implement the Agents SDK's `Shell` interface by forwarding each command to
   `sandbox.runCommand()`.
3. Give an agent `shellTool({ shell })` and run it on the question.
4. Print the answer and destroy the sandbox.

## Setup

Follow [Run any example](README.md#run-any-example) with
`examples/openai-agents-repo-qa`. The `.env` needs:

| Variable | Where to get it |
| --- | --- |
| `COMPUTE_API_KEY` | [ComputeSDK dashboard](https://platform.computesdk.com) → Settings → API keys |
| `OPENAI_API_KEY` | [OpenAI platform](https://platform.openai.com/api-keys) |
| `OPENAI_DEFAULT_MODEL` | Optional; the SDK picks a default model |
| `COMPUTE_PROVIDER` | Optional, for example `daytona` |

The sandbox image needs `git` and outbound network access to GitHub.

## Clone the repository

```typescript
const clone = await sandbox.runCommand(
  `git clone --depth 50 https://github.com/${repo}.git ${REPO_DIR}`,
  { timeout: 120_000 },
);
```

The script checks that `repo` looks like `owner/name` before putting it in a
command. Validate anything from user input before it reaches a shell, even
inside a sandbox. `--depth 50` keeps the clone fast but leaves recent history
for `git log`.

## Implement the shell

The Agents SDK's `shellTool` takes any object with a `run(action)` method. Each
action carries one or more commands and optional limits:

```typescript
const sandboxShell: Shell = {
  async run(action: ShellAction): Promise<ShellResult> {
    const timeout = Math.min(action.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
    const limit = action.maxOutputLength ?? DEFAULT_MAX_OUTPUT;
    const output: ShellResult['output'] = [];
    for (const command of action.commands) {
      const r = await sandbox.runCommand(command, { cwd: REPO_DIR, timeout });
      output.push({
        stdout: r.stdout.slice(0, limit),
        stderr: r.stderr.slice(0, limit),
        outcome: { type: 'exit', exitCode: r.exitCode },
      });
    }
    return { output, maxOutputLength: limit };
  },
};
```

This is the whole integration. The SDK's built-in local shell would run these
commands on your machine; this one sends them to an isolated sandbox instead.
Use `MAX_TIMEOUT_MS` to enforce your application's own command budget. The
hosted SDK uses tracked processes automatically for commands over 790 seconds.

## Create and run the agent

```typescript
const agent = new Agent({
  name: 'Repo explorer',
  instructions:
    `You answer questions about the git repository checked out in your shell's working directory (${REPO_DIR}). ` +
    'Explore with commands such as ls, find, grep -rn, cat, sed -n and git log before answering. ' +
    'Cite file paths with line numbers, and say so plainly when the code does not answer the question.',
  tools: [shellTool({ shell: sandboxShell, needsApproval: false })],
});

const result = await run(agent, `Repository: ${repo}\n\nQuestion: ${question}`, { maxTurns: 20 });
```

`needsApproval: false` is safe here because the sandbox is disposable and holds
nothing but a public clone. If the sandbox holds secrets or can reach private
networks, require approval for some commands.

## Run it

```bash
pnpm start
pnpm start vercel/ms "How are units like 2h or 1.5d parsed?"
```

Each command appears as `$ grep -rn ...`. The answer cites the files and
functions involved.

## Adapt it

- **Private repositories:** pass a token through `env` on the clone command
  only, and don't give the agent a tool that can print it.
- **Run the tests too:** install dependencies after cloning. The agent can then
  run the test suite to check its claims.
- **Repeat questions:** keep one sandbox per repository alive and reconnect
  with `compute.instances.getById()`, so each question skips the clone.
