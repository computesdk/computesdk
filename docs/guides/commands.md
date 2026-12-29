# Run commands

Run generated code, tests or scripts in a sandbox. Complete the [CLI](../getting-started/quick-start.md)
or [TypeScript](../getting-started/sdk-quick-start.md) quickstart first.

{% tabs %}
{% tab title="CLI" %}

For project commands, [sync your application](../cli/project-sync.md) to `/app`
and install its dependencies first.

```bash
compute exec echo hello
compute exec --cwd /app --timeout 120 npm test
compute exec --stream "npm run build"
```

Commands use the selected sandbox. `compute use <id>` changes the selection;
`compute exec <id> <command>` runs on an explicit sandbox.

{% endtab %}
{% tab title="TypeScript" %}

```typescript
import { compute } from 'computesdk';

const sandbox = await compute.instances.create();
try {
  const result = await sandbox.runCommand('echo hello');
  console.log(result.stdout);
  if (result.exitCode !== 0) {
    throw new Error(result.stderr || `Command exited ${result.exitCode}`);
  }
} finally {
  await sandbox.destroy();
}
```

For a project already uploaded to `/app`, set `cwd` and a command timeout:

```typescript
const result = await sandbox.runCommand('npm test', {
  cwd: '/app',
  timeout: 120000,
  onStdout: (chunk) => process.stdout.write(chunk),
});
```

{% endtab %}
{% endtabs %}

## Long-running work

The CLI can follow a long-running process or detach and return a job ID:

```bash
compute exec --timeout 0 "long-running-command"
compute exec --detach "long-running-command"
compute logs <sandbox-id> <job-id> --follow
compute ps
```

In the SDK, `runCommand(command, { background: true })` starts detached work.
For hosted sandboxes, pass a timeout above 790 seconds to `runCommand` to wait
for longer work. The SDK follows a tracked process and returns the usual result.
On an image that can't run tracked processes (bare Alpine without Node.js),
the SDK warns and runs the command once with a 790-second timeout instead.
A command's timeout is separate from the sandbox's lifetime: ending a command
does not release compute.
CLI `--timeout` uses seconds; SDK `timeout` uses milliseconds.

## Read a result

A result's `exitCode` alone can hide what happened. Check these fields too:

- `timedOut`: `true` when the command was killed at its `timeout`. It still
  exits 124, but a command that exits 124 on its own doesn't set it.
- `truncated`: `true` when the output was cut. Hosted sandboxes return the
  last 1 MiB of each stream, and the SDK logs a warning. `stdoutBytes` and
  `stderrBytes` give the full sizes. Pass `onStdout`/`onStderr` to stream all
  of the output; for a command with a timeout above 790 seconds, redirect the
  output to a file and read the file.

```typescript
const result = await sandbox.runCommand('npm test', { timeout: 120000 });
if (result.timedOut) throw new Error('npm test timed out');
if (result.truncated) console.warn(`stdout was ${result.stdoutBytes} bytes`);
```

See [CLI execution details](../cli/execution.md) for shell quoting, streaming,
exit codes and process recovery. For development servers, continue with
[application previews](previews.md). For API failures and safe retries, see
[errors and limits](../sdk/errors.md).
