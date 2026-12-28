import { afterAll, describe, expect, it } from 'vitest';
import { tuist } from '../index';

// Live: boots a real macOS VM through the standard `os` option
// (docs/reference/os.md). Ways it can go wrong: `os: 'macos'` boots Linux
// (platform not sent), the Mac isn't Apple silicon, it lacks the Xcode or git
// a macOS Actions job needs, or the box is left running. Whether sudo and
// Homebrew are there is printed, not asserted: it decides whether workflows
// that install tools can run, which the platform's `actMacos` admission uses.
const skip = !process.env.TUIST_TOKEN || !process.env.TUIST_ACCOUNT_HANDLE;

describe.skipIf(skip)('Tuist macOS (live)', () => {
  const provider = tuist({});
  let instance: Awaited<ReturnType<typeof provider.instances.create>> | undefined;

  afterAll(async () => {
    await instance?.destroy();
  }, 120_000);

  it('boots an Apple silicon Mac with Xcode and git', async () => {
    instance = await provider.instances.create({ os: 'macos', timeout: 15 * 60_000 });
    const run = async (command: string) => {
      const result = await instance!.runCommand(command);
      return { ...result, out: `${result.stdout}${result.stderr}`.trim() };
    };
    const os = await run('uname -s; uname -m; sw_vers -productVersion');
    expect(os.exitCode).toBe(0);
    expect(os.out).toMatch(/^Darwin\s+arm64\s+\d+\.\d+/);
    expect((await run('xcodebuild -version')).out).toMatch(/Xcode \d+/);
    expect((await run('git --version')).exitCode).toBe(0);
    const sudo = await run('sudo -n true && echo yes || echo no');
    const brew = await run('command -v brew || echo none');
    console.log(`[tuist macos] ${os.out.replace(/\s+/g, ' ')}; sudo: ${sudo.out}; brew: ${brew.out}`);
  }, 15 * 60_000);
});
