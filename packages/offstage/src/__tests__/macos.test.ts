import { afterAll, describe, expect, it } from 'vitest';
import { offstage } from '../index';

// Live: an Offstage create through the standard `os` option boots a real Mac
// (docs/reference/os.md). Ways it can go wrong: `os: 'macos'` is refused or
// leaks into the request, the Mac isn't Apple silicon, or the box is left
// running. Whether sudo and Homebrew are there is printed, not asserted: it is
// why Offstage stays out of macOS Actions jobs (no sudo or Homebrew).
describe.skipIf(!process.env.OFFSTAGE_API_KEY)('Offstage macOS (live)', () => {
  const provider = offstage({});
  let instance: Awaited<ReturnType<typeof provider.instances.create>> | undefined;

  afterAll(async () => {
    await instance?.destroy();
  }, 120_000);

  it('boots an Apple silicon Mac for os: macos', async () => {
    // Bounded, so a failed destroy can't leave the Mac up for Offstage's 24 h default.
    instance = await provider.instances.create({ os: 'macos', timeout: 15 * 60_000 });
    const run = async (command: string) => {
      const result = await instance!.runCommand(command);
      return { ...result, out: `${result.stdout}${result.stderr}`.trim() };
    };
    const os = await run('uname -s; uname -m; sw_vers -productVersion');
    expect(os.exitCode).toBe(0);
    expect(os.out).toMatch(/^Darwin\s+arm64\s+\d+\.\d+/);
    const sudo = await run('sudo -n true 2>/dev/null && echo yes || echo no');
    const brew = await run('command -v brew || echo none');
    console.log(`[offstage macos] ${os.out.replace(/\s+/g, ' ')}; sudo: ${sudo.out}; brew: ${brew.out}`);
  }, 15 * 60_000);
});
