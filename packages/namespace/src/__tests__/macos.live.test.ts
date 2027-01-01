import { afterAll, describe, expect, it } from 'vitest';
import { namespace } from '../index';

// Live: a Namespace create through the standard `os` option boots a real Mac
// (docs/reference/os.md). Ways it can go wrong: the Mac isn't Apple silicon;
// commands can't reach it without a container, or can't find `sh`; create-time
// envs never reach a command, or override a command's own env or PATH; a Mac looked up by id is driven as Linux; files
// can't be written or read back; or the box is left running. Whether sudo,
// Homebrew, git and Xcode are there decides whether Mac Actions jobs can run
// here, so each is printed and sudo/git are asserted.
describe.skipIf(!process.env.NSC_TOKEN)('Namespace macOS (live)', () => {
  const provider = namespace({});
  let sandbox: Awaited<ReturnType<typeof provider.sandbox.create>> | undefined;

  afterAll(async () => {
    await sandbox?.destroy();
  }, 120_000);

  it('boots an Apple silicon Mac and drives it without a container', async () => {
    // Bounded, so a failed destroy can't leave the Mac billing past 15 minutes.
    sandbox = await provider.sandbox.create({ os: 'macos', timeout: 15 * 60_000, envs: { CSDK_LIVE: "mac 'ok'" } });
    const run = async (command: string) => {
      const result = await sandbox!.runCommand(command);
      return { ...result, out: `${result.stdout}${result.stderr}`.trim() };
    };
    const os = await run('uname -s; uname -m; sw_vers -productVersion');
    expect(os.exitCode).toBe(0);
    expect(os.out).toMatch(/^Darwin\s+arm64\s+\d+\.\d+/);
    expect((await run('printf %s "$CSDK_LIVE"')).out).toBe("mac 'ok'");
    // A command's own env wins over the create-time one, and its PATH over the Mac's default.
    const own = await sandbox.runCommand('printf "%s|%s" "$CSDK_LIVE" "$PATH"', { env: { CSDK_LIVE: "cmd 'wins'", PATH: '/usr/bin:/bin' } });
    expect(own.stdout).toBe("cmd 'wins'|/usr/bin:/bin");

    const sudo = await run('sudo -n true 2>/dev/null && echo yes || echo no');
    const brew = await run('command -v brew || echo none');
    const git = await run('git --version');
    const xcode = await run('xcodebuild -version 2>/dev/null | head -1 || echo none');
    const who = await run('id -un; echo "$HOME"; pwd');
    console.log(`[namespace macos] ${os.out.replace(/\s+/g, ' ')}; user/home/cwd: ${who.out.replace(/\s+/g, ' ')}; sudo: ${sudo.out}; brew: ${brew.out}; git: ${git.out}; xcode: ${xcode.out}`);
    expect(sudo.out).toBe('yes');
    expect(git.exitCode).toBe(0);

    const home = (await run('printf %s "$HOME"')).out;
    await sandbox.filesystem.writeFile(`${home}/csdk-live.txt`, 'namespace-mac-ok');
    expect(await sandbox.filesystem.readFile(`${home}/csdk-live.txt`)).toBe('namespace-mac-ok');

    // A later request reconnects by id: it must still drive the Mac, envs included.
    const found = await provider.sandbox.getById(sandbox.sandboxId);
    expect(found).not.toBeNull();
    const again = await found!.runCommand('uname -s; printf %s "$CSDK_LIVE"');
    expect(`${again.stdout}`.trim()).toBe("Darwin\nmac 'ok'");
  }, 15 * 60_000);
});
