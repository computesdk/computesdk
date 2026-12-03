---
description: Install Claude Code in a ComputeSDK sandbox, run it headlessly with full permissions and stream its events to your terminal.
---

# Run Claude Code headlessly

This guide runs the [Claude Code](https://code.claude.com) CLI inside a sandbox.
Claude Code gets full permissions in a disposable machine, and none on yours.
Your script starts it in the background and streams its progress back, so the
task can run for many minutes.

Source: [`examples/claude-code-headless`](https://github.com/computesdk/computesdk/tree/main/examples/claude-code-headless)

## How it works

1. Create a sandbox and install `@anthropic-ai/claude-code` with npm.
2. Start `claude -p` as a background process. It writes stream-JSON events to
   a log file and records its exit code when done.
3. Poll the log every two seconds and print new events: Claude's messages, each
   tool call and the final result.
4. List the files Claude Code created, run its tests yourself and destroy the
   sandbox.

## Setup

Follow [Run any example](README.md#run-any-example) with
`examples/claude-code-headless`. The `.env` needs:

| Variable | Where to get it |
| --- | --- |
| `COMPUTE_API_KEY` | [ComputeSDK dashboard](https://platform.computesdk.com) → Settings → API keys |
| `ANTHROPIC_API_KEY` | [Claude Console](https://platform.claude.com); passed to Claude Code inside the sandbox |
| `COMPUTE_PROVIDER` | Optional, for example `e2b` |

The sandbox image needs Node.js 18 or later with npm, and outbound network
access to npm and the Anthropic API.

## Install Claude Code

```typescript
const install = await sandbox.runCommand(
  'npm install --silent --prefix "$HOME/.claude-code" @anthropic-ai/claude-code',
  { timeout: 240_000 },
);
```

`--prefix` installs into the home directory, which works whether or not the
sandbox user can write to global npm paths. To skip this step on every run,
bake the CLI into a custom image or snapshot and pass `image` or `snapshotId`
when you create the sandbox.

## Start it in the background

```typescript
await sandbox.filesystem.writeFile(`${ROOT}/task.txt`, TASK);

await sandbox.runCommand(
  `sh -c 'cd "${WORKDIR}" && "$HOME/.claude-code/node_modules/.bin/claude" -p "$(cat ${ROOT}/task.txt)" ` +
    `--output-format stream-json --verbose --permission-mode bypassPermissions ` +
    `> ${LOG} 2> ${ERR}; echo $? > ${EXIT}'`,
  { background: true, env: { ANTHROPIC_API_KEY: anthropicKey, IS_SANDBOX: '1' } },
);
```

- **`background: true`** returns immediately. A buffered command is capped at
  290 seconds, and a coding task can take much longer.
- **The whole line is one `sh -c '...'`** so the redirects and `;` stay
  together. Some providers wrap background commands in `nohup ... &`, which
  would otherwise split them.
- **`cd` is part of the command** rather than a `cwd` option, because not every
  provider applies `cwd` to background processes.
- **The prompt goes in a file**, read with `$(cat ...)`, so quotes in your task
  can't break the shell command.
- **`--output-format stream-json --verbose`** writes one JSON event per line, so
  the log can be read while it is still being written.
- **`--permission-mode bypassPermissions`** lets Claude Code edit files and run
  commands without prompting. Only do this in an isolated environment like this
  one. `IS_SANDBOX=1` tells Claude Code it is in one, which it requires before
  bypassing permissions as root.
- **`env`** passes your API key to this process only. It isn't written to disk
  in the sandbox.

## Follow the log

```typescript
let seen = 0;
while (true) {
  // Once the exit file exists, the log is complete, including its last line.
  const done = (await sandbox.runCommand(`cat ${EXIT} 2>/dev/null`)).stdout.trim();
  const chunk = await sandbox.runCommand(`tail -n +${seen + 1} ${LOG} 2>/dev/null`);
  const lines = chunk.stdout.split('\n');
  const last = lines.pop() ?? ''; // partial while Claude Code is still writing
  if (done && last.trim()) lines.push(last);
  for (const line of lines) {
    seen++;
    printEvent(JSON.parse(line));
  }

  if (done) break;
  await sleep(POLL_MS);
}
```

Each poll reads only new lines and holds back a partial last line. The exit
file is checked before the log, so once it exists the final read includes the
closing `result` event. `printEvent` prints `assistant` text,
`tool_use` calls such as `Bash: node --test` or `Write: wordfreq.js`, and the
closing `result` event with turns, duration and cost.

Polling works on every provider. For lower latency, use
`sandbox.startProcess()` with `onStdout` where the provider supports streaming.

## Run it

```bash
pnpm start
pnpm start "Build a tiny markdown-to-HTML converter with tests"
```

Expect the install, then a stream of tool calls as Claude Code writes
`wordfreq.js` and its tests and runs them. It ends with a result line, a file
listing and `Independent test run: PASS (12 tests)`.

## Adapt it

- **Work on a real repo:** `git clone` into `WORKDIR` first, then ask for a
  change. Read `git diff` from the sandbox when it finishes.
- **Other headless agents:** the same pattern of install, background run, log
  file and poll works for Codex CLI, Gemini CLI, OpenCode and Goose. Change the
  install and the command.
- **Fan out:** start one sandbox per task with `Promise.all` to run many
  Claude Code sessions in parallel, each isolated from the others.
