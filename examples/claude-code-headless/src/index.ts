/**
 * Claude Code, headless, in a sandbox
 *
 * Installs the Claude Code CLI inside a sandbox, starts it as a background
 * process in print mode, and streams its JSON event log back to your terminal.
 * Claude Code gets full permissions inside the sandbox and none on your machine.
 *
 *   pnpm start                                      # default task
 *   pnpm start "Build a tiny markdown-to-HTML CLI"  # your own task
 */
import { compute } from 'computesdk';

const POLL_MS = 2_000;
const DEADLINE_MS = 20 * 60_000;

const TASK =
  process.argv.slice(2).join(' ') ||
  'Create a Node.js CLI, wordfreq.js, that prints the ten most common words in a text file with their counts. ' +
    'Ignore case and punctuation. Add tests with node:test in wordfreq.test.js, run them, and fix anything that fails.';

/** The subset of Claude Code's stream-json events this example prints. */
type ClaudeEvent =
  | { type: 'system'; subtype: string; model?: string }
  | { type: 'assistant'; message: { content: Array<{ type: string; text?: string; name?: string; input?: Record<string, unknown> }> } }
  | {
      type: 'result';
      subtype: string;
      is_error?: boolean;
      result?: string;
      num_turns?: number;
      duration_ms?: number;
      total_cost_usd?: number;
    }
  | { type: string };

function describeTool(name: string, input: Record<string, unknown> = {}): string {
  const detail = input.command ?? input.file_path ?? input.pattern ?? input.path ?? '';
  return detail ? `${name}: ${String(detail).split('\n')[0].slice(0, 100)}` : name;
}

function printEvent(event: ClaudeEvent) {
  if (event.type === 'system' && 'model' in event && event.model) {
    console.log(`Claude Code started (${event.model})`);
  } else if (event.type === 'assistant' && 'message' in event) {
    for (const block of event.message.content) {
      if (block.type === 'text' && block.text?.trim()) console.log(`\n${block.text.trim()}`);
      if (block.type === 'tool_use' && block.name) console.log(`  ▶ ${describeTool(block.name, block.input)}`);
    }
  } else if (event.type === 'result' && 'subtype' in event) {
    const e = event as Extract<ClaudeEvent, { type: 'result' }>;
    // An error (a bad API key, say) can still arrive with subtype "success", so check is_error.
    if (e.is_error) {
      console.log(`\nClaude Code failed: ${e.result ?? e.subtype}`);
      return;
    }
    const cost = e.total_cost_usd !== undefined ? `, $${e.total_cost_usd.toFixed(2)}` : '';
    console.log(`\nResult: ${e.subtype} in ${e.num_turns ?? '?'} turns, ${Math.round((e.duration_ms ?? 0) / 1000)}s${cost}`);
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const anthropicKey = process.env.ANTHROPIC_API_KEY;
  if (!anthropicKey) throw new Error('Set ANTHROPIC_API_KEY. Claude Code inside the sandbox uses it.');

  const provider = process.env.COMPUTE_PROVIDER;
  const sandbox = await compute.instances.create({
    timeout: 30 * 60_000,
    label: 'claude-code-headless',
    ...(provider ? { providerOrder: [provider] } : {}),
  });
  console.log(`Sandbox ${sandbox.sandboxId} ready`);

  try {
    // Some providers run as root; others (E2B) run as a user who can't create
    // /workspace. $HOME is writable everywhere, so work under it.
    const home = (await sandbox.runCommand('printf %s "$HOME"')).stdout.trim() || '/tmp';
    const ROOT = `${home}/workspace`;
    const WORKDIR = `${ROOT}/app`;
    const LOG = `${ROOT}/claude.jsonl`;
    const EXIT = `${ROOT}/claude.exit`;
    const ERR = `${ROOT}/claude.err`;

    const node = await sandbox.runCommand('node --version');
    if (node.exitCode !== 0) throw new Error('This example needs Node.js 18+ and npm in the sandbox image.');

    console.log('Installing Claude Code…');
    const install = await sandbox.runCommand(
      'npm install --silent --prefix "$HOME/.claude-code" @anthropic-ai/claude-code',
      { timeout: 240_000 },
    );
    if (install.exitCode !== 0) throw new Error(`npm install failed:\n${install.stderr}`);

    await sandbox.runCommand(`mkdir -p ${WORKDIR}`);
    await sandbox.filesystem.writeFile(`${ROOT}/task.txt`, TASK);

    // Background process: the agent may run far longer than one request allows,
    // so it writes events to a file and records its exit code when it finishes.
    // IS_SANDBOX=1 tells Claude Code it is in a disposable environment, which
    // allows bypassPermissions when the sandbox user is root.
    // One sh -c string: some providers wrap background commands as
    // `nohup <cmd> > /dev/null 2>&1 &`, which would split our `;` and redirects.
    // cd inside it too, since not every provider applies `cwd` to background processes.
    await sandbox.runCommand(
      `sh -c 'cd "${WORKDIR}" && "$HOME/.claude-code/node_modules/.bin/claude" -p "$(cat ${ROOT}/task.txt)" ` +
        `--output-format stream-json --verbose --permission-mode bypassPermissions ` +
        `> ${LOG} 2> ${ERR}; echo $? > ${EXIT}'`,
      { background: true, env: { ANTHROPIC_API_KEY: anthropicKey, IS_SANDBOX: '1' } },
    );

    // Follow the log: read only lines we haven't seen. Check for the exit file
    // first: once it exists the log is complete, so the last line is too.
    let seen = 0;
    const deadline = Date.now() + DEADLINE_MS;
    while (true) {
      const done = (await sandbox.runCommand(`cat ${EXIT} 2>/dev/null`)).stdout.trim();
      const chunk = await sandbox.runCommand(`tail -n +${seen + 1} ${LOG} 2>/dev/null`);
      const lines = chunk.stdout.split('\n');
      const last = lines.pop() ?? ''; // a partial line while Claude Code is still writing
      if (done && last.trim()) lines.push(last);
      for (const line of lines) {
        seen++;
        try {
          printEvent(JSON.parse(line) as ClaudeEvent);
        } catch {
          // Not JSON; ignore.
        }
      }

      if (done) {
        const code = Number(done);
        if (code !== 0) {
          const err = await sandbox.runCommand(`tail -n 20 ${ERR}`);
          throw new Error(`Claude Code exited with ${code}:\n${err.stdout}`);
        }
        break;
      }
      if (Date.now() > deadline) throw new Error('Timed out waiting for Claude Code');
      await sleep(POLL_MS);
    }

    console.log('\n--- files Claude Code created ---');
    console.log((await sandbox.runCommand('ls -la', { cwd: WORKDIR })).stdout);
    // node --test exits 0 when it finds no tests, so also require at least one.
    const tests = await sandbox.runCommand('node --test --test-reporter=tap', { cwd: WORKDIR, timeout: 120_000 });
    const count = Number(/^# tests (\d+)/m.exec(tests.stdout)?.[1] ?? 0);
    const verdict = tests.exitCode !== 0 ? 'FAIL' : count === 0 ? 'NO TESTS FOUND' : `PASS (${count} tests)`;
    console.log(`Independent test run: ${verdict}`);
  } finally {
    await sandbox.destroy();
    console.log('Sandbox destroyed');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
