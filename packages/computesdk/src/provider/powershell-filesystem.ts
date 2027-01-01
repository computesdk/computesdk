/**
 * Filesystem fallback for Windows instances, built on the provider's plain
 * `runCommand` the way `ShellFileSystem` is for POSIX ones. Every operation is
 * one Windows PowerShell 5.1 script (the version every Windows Server image
 * ships). File bytes and names cross the exec boundary as base64 so binary
 * content, newlines and odd filenames survive.
 *
 * Paths are resolved against PowerShell's current location, not the process's
 * working directory (.NET's `[IO.File]` reads the latter), so a relative path
 * means the same thing here as in a command run with the same `cwd`.
 */
import { randomBytes } from 'node:crypto';
import type { FileEntry, InstanceFileSystem } from '../index';
import type { CommandRunner } from './shell-process';
import { psQuote } from './powershell';

/**
 * base64 characters sent per write exec. An adapter may send a script as
 * `powershell.exe -EncodedCommand` (UTF-16 base64, about 2.7 characters per
 * script character) on a Windows command line, which stops at 32,767
 * characters; 8 KiB keeps a whole write script under it. SSM writes the
 * script to a file and has no such limit, but one size fits both.
 */
const WRITE_CHUNK_CHARS = 8 * 1024;

const NOT_FOUND_EXIT = 44;

/** Stop on the first error (non-zero exit), and no progress records on the output. */
const PRELUDE = "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; ";

/** `$p`: the full path of `path`, resolved the way a cmdlet would, whether or not it exists. */
function resolvePath(variable: string, path: string): string {
  return `$${variable} = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath(${psQuote(path)}); `;
}

function decode(stdout: string): string {
  return Buffer.from(stdout.replace(/\s+/g, ''), 'base64').toString('utf8');
}

export class PowerShellFileSystem implements InstanceFileSystem {
  constructor(private readonly run: CommandRunner) {}

  private async exec(script: string, what: string, path: string): Promise<string> {
    const result = await this.run(PRELUDE + script);
    if (result.exitCode === NOT_FOUND_EXIT) {
      throw new Error(`ENOENT: no such file or directory, ${what} '${path}'`);
    }
    if (result.exitCode !== 0) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(`${what} '${path}' failed (exit ${result.exitCode})${detail ? `: ${detail}` : ''}`);
    }
    return result.stdout;
  }

  async readFile(path: string): Promise<string> {
    return decode(await this.exec(
      `${resolvePath('p', path)}if (-not [IO.File]::Exists($p)) { exit ${NOT_FOUND_EXIT} }; ` +
      '[Console]::Out.Write([Convert]::ToBase64String([IO.File]::ReadAllBytes($p)))',
      'open', path,
    ));
  }

  async writeFile(path: string, content: string): Promise<void> {
    const tmpPath = `${path}.computesdk-${randomBytes(6).toString('hex')}`;
    const paths = `${resolvePath('p', path)}${resolvePath('t', tmpPath)}`;
    const encoded = Buffer.from(content, 'utf8').toString('base64');
    const chunks: string[] = [];
    for (let i = 0; i < encoded.length; i += WRITE_CHUNK_CHARS) chunks.push(encoded.slice(i, i + WRITE_CHUNK_CHARS));

    const mkParent = '[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($p)) | Out-Null; ';
    const create = (chunk: string) => `[IO.File]::WriteAllBytes($t, [Convert]::FromBase64String('${chunk}')); `;
    const append = (chunk: string) =>
      `$b = [Convert]::FromBase64String('${chunk}'); $f = [IO.File]::Open($t, 'Append', 'Write'); ` +
      'try { $f.Write($b, 0, $b.Length) } finally { $f.Close() }; ';
    const replace = 'Move-Item -LiteralPath $t -Destination $p -Force';
    try {
      if (chunks.length <= 1) {
        await this.exec(paths + mkParent + create(chunks[0] ?? '') + replace, 'write', path);
        return;
      }
      await this.exec(paths + mkParent + create(chunks[0]!), 'write', path);
      for (const chunk of chunks.slice(1)) await this.exec(paths + append(chunk), 'write', path);
      await this.exec(paths + replace, 'write', path);
    } catch (err) {
      await this.run(`${PRELUDE}${resolvePath('t', tmpPath)}Remove-Item -LiteralPath $t -Force -ErrorAction SilentlyContinue`).catch(() => {});
      throw err;
    }
  }

  async mkdir(path: string): Promise<void> {
    await this.exec(`${resolvePath('p', path)}[IO.Directory]::CreateDirectory($p) | Out-Null`, 'mkdir', path);
  }

  async readdir(path: string): Promise<FileEntry[]> {
    const script =
      `${resolvePath('p', path)}if (-not [IO.Directory]::Exists($p)) { exit ${NOT_FOUND_EXIT} }; ` +
      '$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc); ' +
      'foreach ($e in Get-ChildItem -LiteralPath $p -Force) { ' +
      "$t = if ($e.PSIsContainer) { 'd' } else { 'f' }; " +
      '$s = if ($e.PSIsContainer) { 0 } else { $e.Length }; ' +
      '$m = [int64][Math]::Floor(($e.LastWriteTimeUtc - $epoch).TotalSeconds); ' +
      '$n = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($e.Name)); ' +
      '[Console]::Out.Write("$t`t$s`t$m`t$n`n") }';
    const stdout = await this.exec(script, 'scandir', path);
    const entries: FileEntry[] = [];
    for (const line of stdout.split('\n')) {
      const [type, size, mtime, name] = line.trim().split('\t');
      if (!name) continue;
      entries.push({
        name: decode(name),
        type: type === 'd' ? 'directory' : 'file',
        size: Number(size) || 0,
        ...(mtime ? { modified: new Date(Number(mtime) * 1000) } : {}),
      });
    }
    return entries;
  }

  async exists(path: string): Promise<boolean> {
    const stdout = await this.exec(
      `${resolvePath('p', path)}if (Test-Path -LiteralPath $p) { 'yes' } else { 'no' }`,
      'exists', path,
    );
    return stdout.trim() === 'yes';
  }

  async remove(path: string): Promise<void> {
    await this.exec(
      `${resolvePath('p', path)}if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force }`,
      'remove', path,
    );
  }
}
