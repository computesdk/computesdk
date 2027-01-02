import { describe, expect, it, vi } from 'vitest';
import { defineProvider } from '../provider/factory';
import { PowerShellFileSystem } from '../provider/powershell-filesystem';
import { powershellScript, psEncodedCommand, psQuote } from '../provider/powershell';
import type { CommandResult } from '../types/universal-instance';

// The ways the Windows filesystem fallback can go wrong, each covered below:
// - a path with a quote breaks out of its PowerShell string
// - a relative path resolves against the process's directory, not PowerShell's location
// - a missing file reads as empty instead of ENOENT
// - a large write is sent as one command, past a Windows command line's 32,767 characters
// - a failed write leaves its temp file behind
// - readdir mangles names (spaces, tabs, non-ASCII) or loses directory/file types
// - a Windows instance gets the POSIX ShellFileSystem, or the POSIX-only process tiers
//   send it a `sh` script

const ok = (stdout = ''): CommandResult => ({ stdout, stderr: '', exitCode: 0, durationMs: 0 });

function recorder(reply: (script: string) => CommandResult = () => ok()) {
  const scripts: string[] = [];
  const run = vi.fn(async (script: string) => {
    scripts.push(script);
    return reply(script);
  });
  return { scripts, fs: new PowerShellFileSystem(run), run };
}

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('psQuote', () => {
  it('doubles single quotes and nothing else', () => {
    expect(psQuote("C:\\it's here\\$HOME `x`")).toBe("'C:\\it''s here\\$HOME `x`'");
  });
});

describe('powershellScript', () => {
  it('sets env and cwd with quotes doubled, and reports a failing native program or statement', () => {
    const script = powershellScript('git --version', { env: { TOKEN: "it's $secret" }, cwd: "C:\\work\\o'dir" }, ['. $env:USERPROFILE\\env.ps1']);
    expect(script).toContain("$env:TOKEN = 'it''s $secret'");
    expect(script).toContain("Set-Location -LiteralPath 'C:\\work\\o''dir' -ErrorAction Stop");
    expect(script.indexOf('env.ps1')).toBeLessThan(script.indexOf('$env:TOKEN'));
    // PowerShell 5.1 writes redirected stdout in the OEM code page unless told UTF-8.
    expect(script.split('\n').indexOf('[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)')).toBeGreaterThanOrEqual(0);
    expect(script.indexOf('OutputEncoding')).toBeLessThan(script.indexOf('& {'));
    expect(script).toContain('& {\ngit --version\n}');
    expect(script).toContain('if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }');
    expect(script).toContain('if (-not $__csdk_ok) { exit 1 }');
    expect(() => powershellScript('x', { env: { 'BAD-NAME': 'v' } })).toThrow(/Invalid environment variable name/);
  });

  it('detaches a background command through Win32_Process.Create, carrying its env and cwd', () => {
    const script = powershellScript('.\\server.exe', { background: true, env: { PORT: '8080' }, cwd: 'C:\\app' });
    expect(script).toContain('Invoke-CimMethod -ClassName Win32_Process -MethodName Create');
    const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(script)![1]!;
    const child = Buffer.from(encoded, 'base64').toString('utf16le');
    expect(child).toContain("$env:PORT = '8080'");
    expect(child).toContain("Set-Location -LiteralPath 'C:\\app'");
    expect(child.endsWith('.\\server.exe')).toBe(true);
  });
});

describe('PowerShellFileSystem', () => {
  it('reads a file as base64 through PowerShell path resolution, refusing a missing one as ENOENT', async () => {
    const { fs, scripts } = recorder(() => ok(`${b64('héllo\r\nworld')}\r\n`));
    expect(await fs.readFile("C:\\data\\o'brien.txt")).toBe('héllo\r\nworld');
    expect(scripts[0]).toContain("GetUnresolvedProviderPathFromPSPath('C:\\data\\o''brien.txt')");
    expect(scripts[0]).toContain('exit 44');
    expect(scripts[0]).toMatch(/^\$ErrorActionPreference = 'Stop'/);

    const missing = recorder(() => ({ stdout: '', stderr: '', exitCode: 44, durationMs: 0 }));
    await expect(missing.fs.readFile('nope.txt')).rejects.toThrow("ENOENT: no such file or directory, open 'nope.txt'");
  });

  it('writes a small file in one command: parent directory, temp file, then a move', async () => {
    const { fs, scripts } = recorder();
    await fs.writeFile('out\\a.txt', 'hi');
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p))');
    expect(scripts[0]).toContain(`[Convert]::FromBase64String('${b64('hi')}')`);
    expect(scripts[0]).toMatch(/Move-Item -LiteralPath \$t -Destination \$p -Force$/);
  });

  it('writes a large file in chunks, each command under the Windows command line limit', async () => {
    const { fs, scripts } = recorder();
    const content = 'x'.repeat(100_000);
    await fs.writeFile('big.bin', content);
    expect(scripts.length).toBeGreaterThan(2);
    // Even sent as -EncodedCommand (UTF-16 base64), every script fits a Windows command line.
    for (const script of scripts) expect(`powershell.exe -NoProfile -NonInteractive -EncodedCommand ${psEncodedCommand(script)}`.length).toBeLessThan(32_767);
    expect(scripts.filter((s) => s.includes("'Append'"))).toHaveLength(scripts.length - 2);
    const sent = scripts.map((s) => /FromBase64String\('([^']*)'\)/.exec(s)?.[1] ?? '').join('');
    expect(Buffer.from(sent, 'base64').toString('utf8')).toBe(content);
  });

  it('removes its temp file when a write fails', async () => {
    const { fs, scripts } = recorder((script) => (script.includes('Move-Item')
      ? { stdout: '', stderr: 'Access to the path is denied.', exitCode: 1, durationMs: 0 }
      : ok()));
    await expect(fs.writeFile('locked.txt', 'x')).rejects.toThrow(/write 'locked.txt' failed \(exit 1\): Access to the path is denied/);
    expect(scripts.at(-1)).toMatch(/Remove-Item -LiteralPath \$t -Force -ErrorAction SilentlyContinue$/);
    expect(scripts.at(-1)).toMatch(/locked\.txt\.computesdk-[0-9a-f]{12}/);
  });

  it('lists a directory with types, sizes, times and base64 names', async () => {
    const line = (t: string, s: number, m: number, name: string) => `${t}\t${s}\t${m}\t${b64(name)}`;
    const { fs, scripts } = recorder(() => ok([
      line('d', 0, 1_700_000_000, 'My Documents'),
      line('f', 12, 1_700_000_001, 'tab\there ü.txt'),
      '',
    ].join('\r\n')));
    expect(await fs.readdir('C:\\Users')).toEqual([
      { name: 'My Documents', type: 'directory', size: 0, modified: new Date(1_700_000_000_000) },
      { name: 'tab\there ü.txt', type: 'file', size: 12, modified: new Date(1_700_000_001_000) },
    ]);
    expect(scripts[0]).toContain('Get-ChildItem -LiteralPath $p -Force');
  });

  it('answers exists, and makes and removes paths idempotently', async () => {
    const { fs, scripts } = recorder((script) => ok(script.includes('Test-Path') && !script.includes('Remove-Item') ? 'yes\r\n' : ''));
    expect(await fs.exists('C:\\x')).toBe(true);
    await fs.mkdir('C:\\x\\y');
    await fs.remove('C:\\x');
    expect(scripts[1]).toContain('[IO.Directory]::CreateDirectory($p)');
    expect(scripts[2]).toContain('if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }');
  });
});

describe('InstanceMethods.shell', () => {
  function provider(shell?: 'posix' | 'powershell') {
    const runCommand = vi.fn(async (_instance: { id: string }, _command: string) => ok(`${b64('content')}`));
    const factory = defineProvider<{ id: string }, Record<string, unknown>>({
      name: 'shell-test',
      methods: {
        instances: {
          create: vi.fn(async () => ({ instance: { id: 'i-1' }, instanceId: 'i-1' })),
          getById: vi.fn(async () => null),
          list: vi.fn(async () => []),
          destroy: vi.fn(async () => {}),
          runCommand,
          ...(shell ? { shell: () => shell } : {}),
          getInfo: vi.fn(async () => ({ id: 'i-1', provider: 'shell-test', status: 'running' as const, createdAt: new Date(), timeout: 0 })),
          getUrl: vi.fn(async () => ''),
        },
      },
    });
    return { provider: factory({}), runCommand };
  }

  it('gives a PowerShell instance the PowerShell filesystem', async () => {
    const { provider: p, runCommand } = provider('powershell');
    const instance = await p.instances.create();
    expect(await instance.filesystem.readFile('C:\\a.txt')).toBe('content');
    expect(runCommand.mock.calls[0][1]).toContain('GetUnresolvedProviderPathFromPSPath');
  });

  it('keeps the POSIX filesystem when the adapter declares nothing', async () => {
    const { provider: p, runCommand } = provider();
    const instance = await p.instances.create();
    await instance.filesystem.readFile('/a.txt');
    expect(runCommand.mock.calls[0][1]).toContain('base64 <');
  });

  it('refuses the POSIX-only process tiers on a PowerShell instance before running anything', async () => {
    const { provider: p, runCommand } = provider('powershell');
    const instance = await p.instances.create();
    await expect(instance.startProcess('Start-Sleep 1')).rejects.toThrow(/startProcess needs a POSIX shell.*runs Windows PowerShell/);
    await expect(instance.runCommand('dir', { onStdout: () => {} })).rejects.toThrow(/Streaming runCommand needs a POSIX shell/);
    expect(runCommand).not.toHaveBeenCalled();
  });
});
