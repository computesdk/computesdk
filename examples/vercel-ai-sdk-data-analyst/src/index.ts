/**
 * Vercel AI SDK data analyst
 *
 * Uploads a CSV to a sandbox and gives the model one tool: run Python.
 * The model writes analysis scripts, the sandbox executes them, and the
 * results flow back into the conversation until the question is answered.
 */
import { anthropic } from '@ai-sdk/anthropic';
import { generateText, isStepCount, tool } from 'ai';
import { compute } from 'computesdk';
import { z } from 'zod';

const MAX_OUTPUT = 10_000;

const QUESTION =
  process.argv.slice(2).join(' ') ||
  'Which region grew fastest from the first half of the year to the second, which product drove that growth, ' +
    'and is there any month that looks like an anomaly?';

/** Twelve months of deterministic sales data with a planted trend and one outlier. */
function buildCsv(): string {
  const regions = ['north', 'south', 'east', 'west'];
  const products = ['basic', 'pro', 'enterprise'];
  const rows = ['month,region,product,units,revenue_usd'];
  for (let m = 1; m <= 12; m++) {
    for (const [ri, region] of regions.entries()) {
      for (const [pi, product] of products.entries()) {
        const price = [20, 60, 400][pi];
        let units = 80 + ri * 15 + pi * 10 + ((m * 7 + ri * 3 + pi) % 11);
        if (region === 'west' && product === 'pro' && m > 6) units += m * 18; // planted growth
        if (region === 'south' && m === 9) units = Math.round(units * 0.3); // planted outage
        rows.push(`2026-${String(m).padStart(2, '0')},${region},${product},${units},${units * price}`);
      }
    }
  }
  return rows.join('\n') + '\n';
}

function truncate(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…[truncated]` : text;
}

async function main() {
  const provider = process.env.COMPUTE_PROVIDER;
  const sandbox = await compute.instances.create({
    timeout: 15 * 60_000,
    label: 'vercel-ai-sdk-data-analyst',
    ...(provider ? { providerOrder: [provider] } : {}),
  });
  console.log(`Sandbox ${sandbox.sandboxId} ready`);

  try {
    // Some providers run as root; others (E2B) run as a user who can't create
    // /workspace. $HOME is writable everywhere, so work under it.
    const home = (await sandbox.runCommand('printf %s "$HOME"')).stdout.trim() || '/tmp';
    const WORKDIR = `${home}/workspace`;
    const DATA_PATH = `${WORKDIR}/sales.csv`;

    const python = await sandbox.runCommand('python3 --version');
    if (python.exitCode !== 0) throw new Error('This example needs python3 in the sandbox image.');

    await sandbox.runCommand(`mkdir -p ${WORKDIR}`);
    await sandbox.filesystem.writeFile(DATA_PATH, buildCsv());

    const runPython = tool({
      description:
        `Run a Python 3 script in the sandbox and return stdout and stderr. ` +
        `Only the standard library is available (csv, statistics, collections, json). ` +
        `The dataset is at ${DATA_PATH}. Print everything you need to see.`,
      inputSchema: z.object({ code: z.string().describe('A complete Python 3 script') }),
      execute: async ({ code }) => {
        await sandbox.filesystem.writeFile(`${WORKDIR}/analysis.py`, code);
        const r = await sandbox.runCommand('python3 analysis.py', { cwd: WORKDIR, timeout: 60_000 });
        return truncate(`exit code: ${r.exitCode}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
      },
    });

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

    console.log(`\n${result.text}`);
  } finally {
    await sandbox.destroy();
    console.log('\nSandbox destroyed');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
