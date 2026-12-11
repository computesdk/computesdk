/**
 * AI app builder with a live preview
 *
 * Describe an app; Claude writes the files; a sandbox serves them at a URL you
 * can open. Then keep typing changes: Claude edits the files and the preview
 * updates on refresh. Press Enter on an empty line to finish and clean up.
 *
 *   pnpm start
 *   pnpm start "A pomodoro timer with a dark theme and keyboard shortcuts"
 */
import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { compute } from 'computesdk';
import { createInterface } from 'node:readline/promises';
import { z } from 'zod';

const PORT = 3000;

const FIRST_PROMPT =
  process.argv.slice(2).join(' ') ||
  'A habit tracker: add habits, tick them off for today, and show a seven-day streak grid. Save state in localStorage.';

const AppFiles = z.object({
  files: z
    .array(z.object({ path: z.string().describe('Relative path such as index.html or js/app.js'), content: z.string() }))
    .describe('Every file of the app, complete. Unchanged files may be omitted on edits.'),
  summary: z.string().describe('One sentence describing what changed'),
});
type AppFiles = z.infer<typeof AppFiles>;

const SYSTEM =
  'You build small static web apps: plain HTML, CSS and JavaScript with no build step and no npm packages. ' +
  'index.html is the entry point. Use relative paths so the app works from any URL prefix. ' +
  'Write complete, working files with a polished, accessible design.';

/** Paths come from the model, so keep them inside the site directory. */
function safePath(siteDir: string, path: string): string {
  const clean = path.replace(/^\/+/, '');
  if (!clean || clean.split('/').some((part) => part === '..')) throw new Error(`Rejected file path: ${path}`);
  return `${siteDir}/${clean}`;
}

async function main() {
  const provider = process.env.COMPUTE_PROVIDER;
  const sandbox = await compute.instances.create({
    timeout: 60 * 60_000,
    label: 'app-builder-live-preview',
    // Some providers (Modal, Vercel, Buddy) only open ports declared at create.
    ports: [PORT],
    ...(provider ? { providerOrder: [provider] } : {}),
  });
  console.log(`Sandbox ${sandbox.sandboxId} ready`);

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    // Some providers run as root; others (E2B) run as a user who can't create
    // /workspace. $HOME is writable everywhere, so work under it.
    const home = (await sandbox.runCommand('printf %s "$HOME"')).stdout.trim() || '/tmp';
    const SITE_DIR = `${home}/workspace/site`;

    await sandbox.runCommand(`mkdir -p ${SITE_DIR}`);

    // Any static server works; python3 is the most common in default images.
    const python = await sandbox.runCommand('python3 --version');
    if (python.exitCode !== 0) throw new Error('This example serves files with python3; use an image that has it.');
    await sandbox.runCommand(`python3 -m http.server ${PORT} --bind 0.0.0.0 --directory ${SITE_DIR}`, {
      background: true,
    });

    const client = new Anthropic();
    // Earlier turns keep only the request and Claude's one-line summary; the
    // latest turn carries the current files, so the prompt doesn't grow with
    // every copy of every file.
    const turns: Array<{ request: string; summary: string }> = [];
    const current = new Map<string, string>();
    let request = FIRST_PROMPT;
    let url: string | undefined;

    while (request) {
      console.log('\nClaude is writing the app…');
      const filesBlock = [...current].map(([p, c]) => `--- ${p} ---\n${c}`).join('\n');
      const messages: Anthropic.MessageParam[] = [
        ...turns.flatMap(({ request, summary }): Anthropic.MessageParam[] => [
          { role: 'user', content: request },
          { role: 'assistant', content: summary },
        ]),
        {
          role: 'user',
          content: current.size ? `Current files:\n${filesBlock}\n\nChange request: ${request}` : request,
        },
      ];

      const response = await client.beta.messages.parse({
        model: 'claude-opus-5-5',
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        system: SYSTEM,
        messages,
        output_config: { format: betaZodOutputFormat(AppFiles) },
      });
      const app: AppFiles | null = response.parsed_output;
      if (!app) throw new Error(`Claude did not return files (stop reason: ${response.stop_reason})`);

      for (const file of app.files) {
        const target = safePath(SITE_DIR, file.path);
        await sandbox.runCommand(`mkdir -p "${target.slice(0, target.lastIndexOf('/'))}"`);
        await sandbox.filesystem.writeFile(target, file.content);
        current.set(file.path, file.content);
        console.log(`  ✎ ${file.path}`);
      }
      turns.push({ request, summary: app.summary });
      console.log(app.summary);

      url ??= await sandbox.getUrl({ port: PORT });
      console.log(`\nPreview: ${url}`);

      request = (await rl.question('\nDescribe a change (Enter to finish): ')).trim();
    }
  } finally {
    rl.close();
    await sandbox.destroy();
    console.log('Sandbox destroyed');
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
