import { describe, it, expect, vi } from 'vitest';

// The isolate is mocked: `exec` runs the command through the host
// CommandExecutor the adapter wires in, like secure-exec's spawnSync bridge.
vi.mock('secure-exec', () => {
  class NodeRuntime {
    static lastOptions: any;
    constructor(private readonly opts: { systemDriver: { commandExecutor: any } }) {
      NodeRuntime.lastOptions = opts;
    }
    async exec(code: string, { onStdio }: { onStdio: (e: { channel: string; message: string }) => void }) {
      const command = JSON.parse(/\['-c', (".*?")\]/s.exec(code)![1]);
      const child = this.opts.systemDriver.commandExecutor.spawn('sh', ['-c', command], {
        cwd: process.cwd(),
        onStdout: (b: Uint8Array) => onStdio({ channel: 'stdout', message: Buffer.from(b).toString().trimEnd() }),
      });
      const code_ = await child.wait();
      return { code: code_ };
    }
  }
  return {
    NodeRuntime,
    createNodeDriver: (o: unknown) => o,
    createNodeRuntimeDriverFactory: (o: unknown) => o,
    createNodeV8Runtime: async () => ({}),
    createInMemoryFileSystem: () => ({ mkdir: async () => {} }),
    allowAllFs: {},
    allowAllChildProcess: {},
  };
});

import * as secureExecModule from 'secure-exec';
import { secureExec } from '../index';

describe('secure-exec lifetime and command timeout', () => {
  const provider = secureExec({});

  it('declares an unbounded lifetime (a local isolate) and accepts any timeout', async () => {
    expect(provider.sandbox.lifetime).toMatchObject({ unbounded: true });
    const sandbox = await provider.sandbox.create({ timeout: 72 * 3_600_000 });
    expect((await sandbox.getInfo()).timeout).toBe(0);
  });

  it('kills a command that outruns its timeout and returns 124', async () => {
    const sandbox = await provider.sandbox.create();
    const started = Date.now();
    const result = await sandbox.runCommand('sleep 5; echo late', { timeout: 300 });
    expect(result.exitCode).toBe(124);
    expect(result.stdout).not.toContain('late');
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it('sets no isolate time budget by default (it would end an untimed command)', async () => {
    await provider.sandbox.create();
    const opts = (secureExecModule as any).NodeRuntime.lastOptions;
    expect(opts).toHaveProperty('cpuTimeLimitMs', undefined);
    await secureExec({ cpuTimeLimitMs: 5_000 }).sandbox.create();
    expect((secureExecModule as any).NodeRuntime.lastOptions.cpuTimeLimitMs).toBe(5_000);
  });

  it('does not kill a command without a timeout', async () => {
    const sandbox = await provider.sandbox.create();
    const result = await sandbox.runCommand('sleep 0.5; echo done');
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('done');
  });

  it('a timeout does not leak into the next command', async () => {
    const sandbox = await provider.sandbox.create();
    const [first, second] = await Promise.all([
      sandbox.runCommand('sleep 5', { timeout: 200 }),
      sandbox.runCommand('sleep 0.4; echo ok'),
    ]);
    expect(first.exitCode).toBe(124);
    expect(second.exitCode).toBe(0);
  });
});
