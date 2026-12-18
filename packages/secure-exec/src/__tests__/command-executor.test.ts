import { describe, it, expect, vi } from 'vitest';

// Capture the CommandExecutor the provider hands to secure-exec's driver, so it can be
// exercised without the linux-x64-only V8 runtime binary.
const captured: { executor?: any } = {};

vi.mock('secure-exec', () => ({
  NodeRuntime: class {},
  createNodeDriver: (opts: any) => {
    captured.executor = opts.commandExecutor;
    return {};
  },
  createNodeRuntimeDriverFactory: () => ({}),
  createNodeV8Runtime: async () => ({}),
  createInMemoryFileSystem: () => ({ mkdir: async () => {} }),
  allowAllFs: {},
  allowAllChildProcess: {},
}));

vi.mock('@computesdk/provider', () => ({
  defineProvider: (def: any) => def,
}));

import { secureExec } from '../index';

async function getExecutor(allowedCommands?: string[]) {
  const provider: any = secureExec;
  await provider.methods.instances.create({ allowedCommands });
  return captured.executor;
}

describe('secure-exec command executor', () => {
  it('does not crash the host when the spawned command does not exist', async () => {
    const executor = await getExecutor();
    const stderr: string[] = [];
    const proc = executor.spawn('computesdk-missing-binary', [], {
      onStderr: (chunk: Uint8Array) => stderr.push(Buffer.from(chunk).toString()),
    });
    const code = await proc.wait();
    expect(code).toBe(127);
    expect(stderr.join('')).toContain('ENOENT');
  });

  it('still reports the exit code of a command that exists', async () => {
    const executor = await getExecutor();
    const out: string[] = [];
    const proc = executor.spawn('sh', ['-c', 'echo hi; exit 3'], {
      onStdout: (chunk: Uint8Array) => out.push(Buffer.from(chunk).toString()),
    });
    expect(await proc.wait()).toBe(3);
    expect(out.join('')).toBe('hi\n');
  });
});
