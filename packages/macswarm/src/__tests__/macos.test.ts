import { afterAll, describe, expect, it } from 'vitest';
import { macswarm } from '../index';

// Live: a MacSwarm create through the standard `os` option boots a real Mac
// (docs/reference/os.md). Ways it can go wrong: `os: 'macos'` is refused,
// the guest is not Darwin, Xcode is missing, or the box is left running.
describe.skipIf(!process.env.MACSWARM_API_KEY)('MacSwarm macOS (live)', () => {
  const provider = macswarm({});
  let instance: Awaited<ReturnType<typeof provider.instances.create>> | undefined;

  afterAll(async () => {
    await instance?.destroy();
  }, 120_000);

  it('boots a Mac for os: macos with Darwin and Xcode', async () => {
    instance = await provider.instances.create({ os: 'macos', timeout: 15 * 60_000 });
    const run = async (command: string) => {
      const result = await instance!.runCommand(command);
      return { ...result, out: `${result.stdout}${result.stderr}`.trim() };
    };
    const os = await run('uname -s; uname -m; sw_vers -productVersion');
    expect(os.exitCode).toBe(0);
    expect(os.out).toMatch(/^Darwin\b/);
    expect((await run('xcodebuild -version')).out).toMatch(/Xcode \d+/);
  }, 15 * 60_000);
});
