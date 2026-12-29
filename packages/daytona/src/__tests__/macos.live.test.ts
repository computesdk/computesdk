import { afterAll, describe, expect, it } from 'vitest';
import { daytona } from '../index';

// Live: a Daytona Mac through the standard `os` option (docs/reference/os.md).
// Opt-in on top of the key (DAYTONA_MACOS_LIVE=1): a Mac sandbox needs Macs enabled
// for the organization and a reserved Mac, and with auto-reserve on, a create with
// no free Mac buys a 24-hour reservation. Ways it can go wrong: the box isn't
// Apple silicon macOS; commands or files don't work on a Mac; the admin user has
// no passwordless sudo (Mac Actions jobs need it); or the Mac is left running.
describe.skipIf(!process.env.DAYTONA_API_KEY || process.env.DAYTONA_MACOS_LIVE !== '1')('Daytona macOS (live)', () => {
  const provider = daytona({});
  let sandbox: Awaited<ReturnType<typeof provider.sandbox.create>> | undefined;

  afterAll(async () => {
    await sandbox?.destroy();
  }, 120_000);

  it('boots an Apple silicon Mac and drives it', async () => {
    // Bounded: Daytona deletes a non-persistent Mac at its lifetime.
    sandbox = await provider.sandbox.create({ os: 'macos', timeout: 15 * 60_000, envs: { CSDK_LIVE: 'mac-ok' } });
    const run = async (command: string) => {
      const result = await sandbox!.runCommand(command);
      return { ...result, out: `${result.stdout}${result.stderr}`.trim() };
    };
    const os = await run('uname -s; uname -m; sw_vers -productVersion');
    expect(os.exitCode).toBe(0);
    expect(os.out).toMatch(/^Darwin\s+arm64\s+\d+\.\d+/);
    expect((await run('printf %s "$CSDK_LIVE"')).out).toBe('mac-ok');
    const sudo = await run('sudo -n true 2>/dev/null && echo yes || echo no');
    const brew = await run('command -v brew || echo none');
    const xcode = await run('xcodebuild -version 2>/dev/null | head -1 || echo none');
    console.log(`[daytona macos] ${os.out.replace(/\s+/g, ' ')}; sudo: ${sudo.out}; brew: ${brew.out}; xcode: ${xcode.out}`);
    expect(sudo.out).toBe('yes');
    const home = (await run('printf %s "$HOME"')).out;
    await sandbox.filesystem.writeFile(`${home}/csdk-live.txt`, 'daytona-mac-ok');
    expect(await sandbox.filesystem.readFile(`${home}/csdk-live.txt`)).toBe('daytona-mac-ok');
  }, 20 * 60_000);
});
