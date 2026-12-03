/**
 * OpenAI Agents SDK repo Q&A
 *
 * Clones a GitHub repository into a sandbox and plugs the sandbox in as the
 * agent's shell. The agent explores with grep, find, cat and git log, and
 * nothing it runs ever touches your machine.
 *
 *   pnpm start                                   # default repo and question
 *   pnpm start vercel/ms "How are units parsed?" # your own
 */
import { Agent, run, shellTool, type Shell, type ShellAction, type ShellResult } from '@openai/agents';
import { compute } from 'computesdk';

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_OUTPUT = 10_000;

const repo = process.argv[2] ?? 'sindresorhus/slugify';
const question =
  process.argv.slice(3).join(' ') ||
  'How does this library handle non-Latin characters? Point to the files and functions involved.';

async function main() {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Expected owner/name, got "${repo}"`);

  const provider = process.env.COMPUTE_PROVIDER;
  const sandbox = await compute.instances.create({
    timeout: 15 * 60_000,
    label: 'openai-agents-repo-qa',
    ...(provider ? { providerOrder: [provider] } : {}),
  });
  console.log(`Sandbox ${sandbox.sandboxId} ready`);

  try {
    // Some providers run as root; others (E2B) run as a user who can't create
    // /workspace. $HOME is writable everywhere, so work under it.
    const home = (await sandbox.runCommand('printf %s "$HOME"')).stdout.trim() || '/tmp';
    const REPO_DIR = `${home}/workspace/repo`;

    const clone = await sandbox.runCommand(
      `git clone --depth 50 https://github.com/${repo}.git ${REPO_DIR}`,
      { timeout: 120_000 },
    );
    if (clone.exitCode !== 0) {
      throw new Error(`git clone failed (the sandbox image needs git and outbound network):\n${clone.stderr}`);
    }
    console.log(`Cloned ${repo}`);

    // The Agents SDK calls this for every shell tool call; we forward each command to the sandbox.
    const sandboxShell: Shell = {
      async run(action: ShellAction): Promise<ShellResult> {
        const timeout = Math.min(action.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
        const limit = action.maxOutputLength ?? DEFAULT_MAX_OUTPUT;
        const output: ShellResult['output'] = [];
        for (const command of action.commands) {
          console.log(`  $ ${command}`);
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

    const agent = new Agent({
      name: 'Repo explorer',
      instructions:
        `You answer questions about the git repository checked out in your shell's working directory (${REPO_DIR}). ` +
        'Explore with commands such as ls, find, grep -rn, cat, sed -n and git log before answering. ' +
        'Cite file paths with line numbers, and say so plainly when the code does not answer the question.',
      tools: [shellTool({ shell: sandboxShell, needsApproval: false })],
    });

    const result = await run(agent, `Repository: ${repo}\n\nQuestion: ${question}`, { maxTurns: 20 });
    console.log(`\n${result.finalOutput}`);
  } finally {
    await sandbox.destroy();
    console.log('\nSandbox destroyed');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
