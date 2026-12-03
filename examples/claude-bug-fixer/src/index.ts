/**
 * Claude bug fixer
 *
 * Seeds a small Node.js project with a failing test into a sandbox, then lets
 * Claude read files, edit code and run the tests until they pass. Every file
 * read, write and command runs inside the sandbox, never on your machine.
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodTool } from '@anthropic-ai/sdk/helpers/beta/zod';
import { compute } from 'computesdk';
import { z } from 'zod';

const MAX_OUTPUT = 10_000;

// A tiny project with one real bug: slugify() keeps punctuation and collapses nothing.
const PROJECT: Record<string, string> = {
  'package.json': JSON.stringify(
    { name: 'slugify', type: 'module', scripts: { test: 'node --test' } },
    null,
    2,
  ),
  'src/slugify.js': `export function slugify(input) {
  return input.toLowerCase().replace(' ', '-');
}
`,
  'test/slugify.test.js': `import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slugify } from '../src/slugify.js';

test('lowercases and joins words with dashes', () => {
  assert.equal(slugify('Hello World'), 'hello-world');
});

test('replaces every space, not just the first', () => {
  assert.equal(slugify('one two three'), 'one-two-three');
});

test('drops punctuation and collapses repeated separators', () => {
  assert.equal(slugify('  Hello,   World!  '), 'hello-world');
});
`,
};

function truncate(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n…[truncated]` : text;
}

async function main() {
  const provider = process.env.COMPUTE_PROVIDER;
  const sandbox = await compute.instances.create({
    timeout: 15 * 60_000,
    label: 'claude-bug-fixer',
    ...(provider ? { providerOrder: [provider] } : {}),
  });
  console.log(`Sandbox ${sandbox.sandboxId} ready`);

  try {
    // Some providers run as root; others (E2B) run as a user who can't create
    // /workspace. $HOME is writable everywhere, so work under it.
    const home = (await sandbox.runCommand('printf %s "$HOME"')).stdout.trim() || '/tmp';
    const WORKDIR = `${home}/workspace/slugify`;

    const node = await sandbox.runCommand('node --version');
    if (node.exitCode !== 0) throw new Error('This example needs Node.js 20+ in the sandbox image.');

    await sandbox.runCommand(`mkdir -p ${WORKDIR}/src ${WORKDIR}/test`);
    for (const [path, content] of Object.entries(PROJECT)) {
      await sandbox.filesystem.writeFile(`${WORKDIR}/${path}`, content);
    }

    // The tool runner executes one turn's tool calls in parallel. Queue them so a
    // write_file finishes before an npm test that Claude asked for in the same turn.
    let queue: Promise<unknown> = Promise.resolve();
    const serial = <T>(fn: () => Promise<T>): Promise<T> => {
      const next = queue.then(fn, fn);
      queue = next.catch(() => undefined);
      return next;
    };

    // Tools are thin wrappers over the sandbox. Claude never touches the host.
    const listFiles = betaZodTool({
      name: 'list_files',
      description: 'List project files (excluding node_modules), relative to the project root.',
      inputSchema: z.object({}),
      run: () => serial(async () => {
        const r = await sandbox.runCommand("find . -type f -not -path './node_modules/*' | sort", { cwd: WORKDIR });
        return r.stdout || r.stderr;
      }),
    });

    const readFile = betaZodTool({
      name: 'read_file',
      description: 'Read a UTF-8 file. Path is relative to the project root.',
      inputSchema: z.object({ path: z.string() }),
      run: ({ path }) => serial(async () => truncate(await sandbox.filesystem.readFile(`${WORKDIR}/${path}`))),
    });

    const writeFile = betaZodTool({
      name: 'write_file',
      description: 'Overwrite a file with new content. Path is relative to the project root.',
      inputSchema: z.object({ path: z.string(), content: z.string() }),
      run: ({ path, content }) => serial(async () => {
        console.log(`  ✎ ${path}`);
        await sandbox.filesystem.writeFile(`${WORKDIR}/${path}`, content);
        return `Wrote ${content.length} bytes to ${path}`;
      }),
    });

    const runCommand = betaZodTool({
      name: 'run_command',
      description: 'Run a shell command in the project root, for example `npm test`.',
      inputSchema: z.object({ command: z.string() }),
      run: ({ command }) => serial(async () => {
        console.log(`  $ ${command}`);
        const r = await sandbox.runCommand(command, { cwd: WORKDIR, timeout: 120_000 });
        return truncate(`exit code: ${r.exitCode}\n--- stdout ---\n${r.stdout}\n--- stderr ---\n${r.stderr}`);
      }),
    });

    const client = new Anthropic();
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

    // Verify independently rather than trusting the model's summary.
    const verify = await sandbox.runCommand('npm test', { cwd: WORKDIR, timeout: 120_000 });
    console.log(`\nFinal test run: ${verify.exitCode === 0 ? 'PASS' : 'FAIL'}`);
    console.log('\n--- src/slugify.js ---');
    console.log(await sandbox.filesystem.readFile(`${WORKDIR}/src/slugify.js`));
    if (verify.exitCode !== 0) process.exitCode = 1;
  } finally {
    await sandbox.destroy();
    console.log('Sandbox destroyed');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
