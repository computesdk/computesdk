import { afterAll, describe, expect, it } from 'vitest';
import type { HarnessV1NetworkSandboxSession } from '@ai-sdk/harness';
import {
  createComputeSDKNetworkSandboxSession,
  resumeComputeSDKNetworkSandboxSession,
} from '../index';

const apiKey = process.env.COMPUTESDK_API_KEY ?? process.env.COMPUTE_API_KEY;
const provider = process.env.COMPUTESDK_TEST_PROVIDER ?? 'e2b';

describe.skipIf(!apiKey)('ComputeSDK sandbox session (live)', () => {
  let session: HarnessV1NetworkSandboxSession | undefined;

  afterAll(async () => {
    await session?.destroy();
  });

  it('runs commands, moves files and spawns processes in a real sandbox', async () => {
    let prepared = false;
    session = await createComputeSDKNetworkSandboxSession({
      apiKey,
      ports: [8000],
      create: { providerOrder: [provider] },
      template: {
        identity: 'live-test',
        prepare: async ({ session: restricted }) => {
          await restricted.writeTextFile({ path: '/tmp/prepared.txt', content: 'ok' });
          prepared = true;
        },
      },
    });
    expect(prepared).toBe(true);
    expect(session.defaultWorkingDirectory).toMatch(/^\//);
    expect(await session.readTextFile({ path: '/tmp/prepared.txt' })).toBe('ok');

    const run = await session.run({ command: 'echo "$GREETING" && pwd', env: { GREETING: "it's live" }, workingDirectory: '/tmp' });
    expect(run).toMatchObject({ exitCode: 0, stdout: "it's live\n/tmp\n" });
    const capped = await session.run({ command: 'printf 1234567890', maxOutputLength: 4 });
    expect(capped.stdoutLength).toBe(10);
    expect(capped.stdout.length).toBeLessThanOrEqual(10);

    const controller = new AbortController();
    setTimeout(() => controller.abort(), 3_000);
    await expect(
      session.run({ command: 'sh -c "sh -c \'sleep 6; touch /tmp/after-abort\'"', abortSignal: controller.signal }),
    ).rejects.toThrow();
    const signalled = await session.run({ command: 'echo ok', abortSignal: new AbortController().signal });
    expect(signalled).toMatchObject({ exitCode: 0, stdout: 'ok\n' });
    expect((await session.run({ command: 'sleep 6; test -e /tmp/after-abort' })).exitCode).toBe(1);

    const restricted = session.restricted() as unknown as Record<string, unknown>;
    expect(Object.values(restricted).some(v => typeof v === 'object' && v !== null && 'destroy' in v)).toBe(false);

    const big = 'x'.repeat(70 * 1024);
    expect((await session.run({ command: `printf '%s' '${big}' | wc -c` })).stdout.trim()).toBe(String(big.length));

    await session.writeTextFile({ path: '/tmp/work/dir/hello.txt', content: 'line 1\nline 2\nline 3\n' });
    expect(await session.readTextFile({ path: '/tmp/work/dir/hello.txt', startLine: 2, endLine: 2 })).toContain('line 2');
    expect(await session.stat({ path: '/tmp/work/dir/hello.txt' })).toEqual({ type: 'file', size: 21 });
    expect(await session.stat({ path: '/tmp/work/dir' })).toMatchObject({ type: 'directory' });
    expect(await session.stat({ path: '/tmp/work/missing' })).toBeNull();
    expect(await session.readTextFile({ path: '/tmp/work/missing' })).toBeNull();

    const binary = new Uint8Array(5 * 1024 * 1024 + 17);
    for (let i = 0; i < binary.length; i++) binary[i] = (i * 31 + 7) % 256;
    await session.writeBinaryFile({ path: '/tmp/work/blob.bin', content: binary });
    const back = await session.readBinaryFile({ path: '/tmp/work/blob.bin' });
    expect(back?.length).toBe(binary.length);
    expect(Buffer.compare(Buffer.from(back!), Buffer.from(binary))).toBe(0);

    const small = new Uint8Array([0, 255, 10, 13, 0]);
    await session.writeFile({
      path: '/tmp/work/small.bin',
      content: new ReadableStream({ start: c => { c.enqueue(small); c.close(); } }),
    });
    const stream = await session.readFile({ path: '/tmp/work/small.bin' });
    expect(new Uint8Array(await new Response(stream!).arrayBuffer())).toEqual(small);

    await session.run({ command: 'ln -s /tmp/work/dir/hello.txt /tmp/work/link' });
    await session.writeTextFile({ path: '/tmp/work/link', content: 'via link' });
    expect(await session.readTextFile({ path: '/tmp/work/dir/hello.txt' })).toBe('via link');

    const entries = await session.listDirectory({ path: '/tmp/work' });
    expect(entries?.sort((a, b) => a.name.localeCompare(b.name))).toEqual([
      { name: 'blob.bin', type: 'file' },
      { name: 'dir', type: 'directory' },
      { name: 'link', type: 'symlink' },
      { name: 'small.bin', type: 'file' },
    ]);
    expect(await session.listDirectory({ path: '/tmp/nope' })).toBeNull();
    expect(await session.deleteFile({ path: '/tmp/work/small.bin' })).toBe(true);
    expect(await session.deleteFile({ path: '/tmp/work/small.bin' })).toBe(false);
    await expect(session.deleteFile({ path: '/tmp/work/dir' })).rejects.toThrow(/directory/);

    const proc = await session.spawn({ command: 'echo out; echo err >&2; exit 3' });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.wait(),
    ]);
    expect({ stdout, stderr, exit }).toEqual({ stdout: 'out\n', stderr: 'err\n', exit: { exitCode: 3 } });

    const execRun = await session.run({ command: 'exec ls -d /tmp/.computesdk-*.pid', abortSignal: new AbortController().signal });
    expect(execRun.exitCode).toBe(0);
    expect((await session.run({ command: 'ls /tmp/.computesdk-*.pid 2>/dev/null | wc -l' })).stdout.trim()).toBe('0');

    const chatty = await session.spawn({ command: 'for i in 1 2 3; do echo $i; sleep 1; done; exit 5' });
    await chatty.stdout.cancel();
    expect((await chatty.wait()).exitCode).toBe(5);

    const spawnAbort = new AbortController();
    const starting = session.spawn({ command: 'sleep 600', abortSignal: spawnAbort.signal });
    spawnAbort.abort();
    expect((await (await starting).wait()).exitCode).not.toBe(0);

    const sleeper = await session.spawn({ command: 'sleep 600' });
    await sleeper.kill();
    expect((await sleeper.wait()).exitCode).not.toBe(0);

    const endpoint = await session.getPortEndpoint({ port: 8000, protocol: 'ws' });
    expect(endpoint.url).toMatch(/^wss?:\/\//);

    const resumed = await resumeComputeSDKNetworkSandboxSession({ apiKey, sandboxId: session.id });
    expect(await resumed.readTextFile({ path: '/tmp/work/dir/hello.txt' })).toBe('via link');
  }, 600_000);
});
