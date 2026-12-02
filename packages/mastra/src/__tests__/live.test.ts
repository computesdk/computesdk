import { afterAll, describe, expect, it } from 'vitest';
import { ComputeSDKSandbox } from '../index';

const apiKey = process.env.COMPUTESDK_API_KEY ?? process.env.COMPUTE_API_KEY;
const provider = process.env.COMPUTESDK_TEST_PROVIDER ?? 'e2b';

describe.skipIf(!apiKey)('ComputeSDKSandbox (live)', () => {
  const sandbox = new ComputeSDKSandbox({ apiKey, create: { providerOrder: [provider] }, env: { FROM_SANDBOX: 'yes' } });

  afterAll(async () => {
    await sandbox.destroy();
  });

  it('runs commands and background processes in a real sandbox', async () => {
    await sandbox._start();
    expect(sandbox.status).toBe('running');
    expect(sandbox.sandboxId).toBeTruthy();

    const streamed: string[] = [];
    const result = await sandbox.executeCommand!('echo', ["it's $FROM_SANDBOX"], { onStdout: chunk => streamed.push(chunk) });
    expect(result).toMatchObject({ success: true, exitCode: 0, stdout: "it's $FROM_SANDBOX\n" });
    expect(streamed.join('')).toBe("it's $FROM_SANDBOX\n");

    const env = await sandbox.executeCommand!('echo "$FROM_SANDBOX $EXTRA" && pwd', [], { env: { EXTRA: 'extra' }, cwd: '/tmp' });
    expect(env.stdout).toBe('yes extra\n/tmp\n');

    const failed = await sandbox.executeCommand!('echo oops >&2; exit 7');
    expect(failed).toMatchObject({ success: false, exitCode: 7, stderr: 'oops\n' });

    const timedOut = await sandbox.executeCommand!('sleep 60', [], { timeout: 2_000 });
    expect(timedOut).toMatchObject({ success: false, timedOut: true });

    const server = await sandbox.processes.spawn('sleep 600');
    expect((await sandbox.processes.list()).find(p => p.pid === server.pid)?.running).toBe(true);
    expect(await server.kill()).toBe(true);
    expect((await server.wait()).killed).toBe(true);

    const cat = await sandbox.processes.spawn('cat');
    await cat.sendStdin('piped\n');
    await cat.closeStdin!();
    expect((await cat.wait()).stdout).toBe('piped\n');

    const quick = await sandbox.processes.spawn('exit 3');
    const deadline = Date.now() + 30_000;
    let info = (await sandbox.processes.list()).find(p => p.pid === quick.pid);
    while (info?.running && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 500));
      info = (await sandbox.processes.list()).find(p => p.pid === quick.pid);
    }
    expect(info).toMatchObject({ running: false, exitCode: 3 });

    const id = sandbox.sandboxId!;
    await sandbox._stop();
    const attached = new ComputeSDKSandbox({ apiKey, sandboxId: id });
    await attached._start();
    expect((await attached.executeCommand!('echo again')).stdout).toBe('again\n');
    await attached._stop();
    await sandbox._start();
    expect(sandbox.sandboxId).toBe(id);
  }, 600_000);
});
