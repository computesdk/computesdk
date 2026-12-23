import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('@briq-cloud/sdk', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@briq-cloud/sdk')>()),
  nativeSandbox: () => ({
    create: async (input: { labels: Record<string, string> }) => ({ id: 'bq_long', labels: input.labels }),
    run: (...args: unknown[]) => state.run(...args),
  }),
}));

import { briq } from '../index';

type Input = { cmd: string[]; stdin: string; env: Record<string, string>; onChunk(chunk: { stream: string; text: string }): void };
let root: string;

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'briq-long-command-'));
  // The guest exec, run by the local shell with the same argv and stdin.
  state.run.mockImplementation(
    (_id: string, input: Input) =>
      new Promise((resolve) => {
        const env = { ...process.env, ...input.env };
        const child = execFile(input.cmd[0], input.cmd.slice(1), { cwd: root, env }, (error, stdout, stderr) => {
          input.onChunk({ stream: 'stdout', text: stdout });
          input.onChunk({ stream: 'stderr', text: stderr });
          resolve({ exitCode: error ? (error.code ?? null) : 0, timedOut: false });
        });
        child.stdin?.on('error', () => {});
        child.stdin?.end(input.stdin);
      }),
  );
});
afterAll(() => rm(root, { recursive: true, force: true }));

const long = 'x'.repeat(100_000);
const sandbox = () => briq({ apiKey: 'fixture' }).instances.create();

it('runs a command longer than one argument allows from stdin', async () => {
  const instance = await sandbox();
  state.run.mockClear();
  const result = await instance.runCommand(`printf %s '${long}' | wc -c; cat; echo done; exit 3`);
  expect(result).toMatchObject({ stdout: '100000\ndone\n', exitCode: 3 });
  const [, input] = state.run.mock.calls[0];
  expect(input.cmd).toEqual(['/bin/sh', '-c', 'eval "$(command -p cat || echo exit 126)"']);
});

it('reads a long command whatever PATH the caller passes', async () => {
  const instance = await sandbox();
  const result = await instance.runCommand(`printf ok # ${long}`, { env: { PATH: '/nonexistent' } });
  expect(result).toMatchObject({ stdout: 'ok', exitCode: 0 });
});

it('keeps a short command as an argument', async () => {
  const instance = await sandbox();
  state.run.mockClear();
  await instance.runCommand('echo short');
  const [, input] = state.run.mock.calls[0];
  expect(input.cmd).toEqual(['/bin/sh', '-c', 'echo short']);
  expect(input.stdin).toBe('');
});
