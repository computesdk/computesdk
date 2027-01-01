/** Live: `runAsRoot` runs commands as root in /workspace. Skipped without INIS_API_KEY. */
import { describe, expect, it } from 'vitest';
import { inis } from '../index';

describe.skipIf(!process.env.INIS_API_KEY)('inis runAsRoot (live)', () => {
  it('runs as root, keeps the working directory, and can bind port 80', async () => {
    const sandbox = await inis({ runAsRoot: true }).sandbox.create();
    const user = await inis({}).sandbox.getById(sandbox.sandboxId);
    try {
      // The sandbox user's PATH is kept, plus any sbin directory it lacks; HOME is root's.
      const userPath = (await user!.runCommand('echo $PATH')).stdout.trim();
      const extra = ['/usr/local/sbin', '/usr/sbin', '/sbin'].filter((d) => !userPath.split(':').includes(d));
      expect((await sandbox.runCommand('echo $PATH')).stdout).toBe([userPath, ...extra].join(':') + '\n');
      expect((await sandbox.runCommand('echo $HOME')).stdout).toBe('/root\n');
      const r = await sandbox.runCommand('id -u; pwd; python3 -c "import socket; s=socket.socket(); s.bind((\'\', 80)); print(\'bound\')"');
      expect(r).toMatchObject({ exitCode: 0, stdout: '0\n/workspace\nbound\n' });
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it('finds sbin tools such as iptables and dockerd', async () => {
    const sandbox = await inis({ runAsRoot: true }).sandbox.create(process.env.INIS_ROOT_TEMPLATE ? { templateId: process.env.INIS_ROOT_TEMPLATE } : undefined);
    try {
      expect(await sandbox.runCommand('command -v iptables dockerd')).toMatchObject({ exitCode: 0 });
    } finally {
      await sandbox.destroy();
    }
  }, 120_000);

  it.each([true, false])('writes a large file over a root-owned one (runAsRoot %s)', async (runAsRoot) => {
    const sandbox = await inis({ runAsRoot }).sandbox.create();
    try {
      expect((await sandbox.runCommand('sudo -n sh -c "echo old > /workspace/owned.txt" && stat -c %U /workspace/owned.txt')).stdout).toBe('root\n');
      const content = 'x'.repeat(33 * 1024 * 1024);
      await sandbox.filesystem.writeFile('owned.txt', content);
      expect((await sandbox.filesystem.readFile('owned.txt')) === content).toBe(true);
      expect((await sandbox.runCommand('ls -A /workspace | grep -c csdk || true')).stdout).toBe('0\n');
    } finally {
      await sandbox.destroy();
    }
  }, 180_000);

  it('keeps the mode of a replaced file and writes through a symlink', async () => {
    const sandbox = await inis({}).sandbox.create();
    try {
      await sandbox.runCommand('echo old > /workspace/run.sh && chmod 750 /workspace/run.sh && mkdir -p /workspace/data && echo old > /workspace/data/real.txt && ln -s data/real.txt /workspace/link.txt');
      const content = 'y'.repeat(33 * 1024 * 1024);
      await sandbox.filesystem.writeFile('run.sh', content);
      await sandbox.filesystem.writeFile('link.txt', content);
      const r = await sandbox.runCommand('stat -c %a /workspace/run.sh; test -L /workspace/link.txt && echo link; stat -c %s /workspace/data/real.txt; ls -A /workspace /workspace/data | grep -c csdk || true');
      expect(r.stdout).toBe(`750\nlink\n${content.length}\n0\n`);
    } finally {
      await sandbox.destroy();
    }
  }, 180_000);

  it('without runAsRoot, fails a large write into a root-owned directory and leaves no parts', async () => {
    const sandbox = await inis({}).sandbox.create();
    try {
      await sandbox.runCommand('sudo -n mkdir /workspace/rootdir');
      await expect(sandbox.filesystem.writeFile('rootdir/big.txt', 'z'.repeat(33 * 1024 * 1024))).rejects.toThrow(/Permission denied/);
      expect((await sandbox.runCommand('sudo -n ls -A /workspace/rootdir | wc -l')).stdout).toBe('0\n');
    } finally {
      await sandbox.destroy();
    }
  }, 180_000);
});
