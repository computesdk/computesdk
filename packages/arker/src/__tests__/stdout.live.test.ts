import { describe, expect, it } from 'vitest';
import { arker } from '../index';

const live = !!process.env.ARKER_API_KEY;

describe.skipIf(!live)('Arker command stdout (live)', () => {
  it('gives commands a stdout that is not a terminal, keeping the session shell\'s state', async () => {
    const sandbox = await arker({ keepAwake: false }).instances.create();
    try {
      const tty = await sandbox.runCommand('[ -t 1 ] && echo out=tty || echo out=pipe; [ -t 2 ] && echo err=tty >&2 || echo err=pipe >&2');
      expect([tty.stdout, tty.stderr]).toEqual(['out=pipe\n', 'err=pipe\n']);
      expect((await sandbox.runCommand('printf abc')).stdout).toBe('abc');

      await sandbox.runCommand('cd /tmp && export KEPT=1 GONE=1');
      await sandbox.runCommand('unset GONE');
      expect((await sandbox.runCommand('echo "$(pwd) ${KEPT-} ${GONE-unset}"')).stdout).toBe('/tmp 1 unset\n');

      // A command that ends its shell keeps its output and exit code, and the next command runs.
      expect(await sandbox.runCommand('echo before; exit 4')).toMatchObject({ stdout: 'before\n', exitCode: 4 });
      expect(await sandbox.runCommand('set -e; echo before; false; echo after')).toMatchObject({ stdout: 'before\n', exitCode: 1 });
      expect((await sandbox.runCommand('pwd')).stdout).toBe('/tmp\n');

      // A PATH a command exported cannot stop the next command from repairing it.
      await sandbox.runCommand('export PATH=/nonexistent');
      expect(await sandbox.runCommand('export PATH=/usr/bin:/bin; echo fixed')).toMatchObject({ stdout: 'fixed\n', exitCode: 0 });

      // A process left running in the background does not hold the command open.
      const started = Date.now();
      await sandbox.runCommand('sleep 30 &');
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);
});
