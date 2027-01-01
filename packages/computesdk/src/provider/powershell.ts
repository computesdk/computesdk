/**
 * Windows PowerShell building blocks for adapters whose Windows instances run
 * commands as PowerShell scripts (EC2 over SSM, Namespace over CommandService).
 * Everything targets Windows PowerShell 5.1, the version every Windows Server
 * image ships.
 */
import type { RunCommandOptions } from '../types/universal-instance';

/** A PowerShell single-quoted string literal: only `'` is special, and doubles. */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** A script as `powershell.exe -EncodedCommand` takes it: base64 of UTF-16LE. */
export function psEncodedCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** The statements that give a command its env and cwd; a cwd that doesn't exist fails the command (exit 1). */
function psSetup(options?: Pick<RunCommandOptions, 'env' | 'cwd'>): string[] {
  const lines: string[] = [
    // Tools that read HOME get the profile directory (SSM runs as SYSTEM with no HOME).
    'if (-not $env:HOME) { $env:HOME = $env:USERPROFILE }',
  ];
  for (const [key, value] of Object.entries(options?.env ?? {})) {
    if (!ENV_NAME.test(key)) throw new Error(`Invalid environment variable name: ${JSON.stringify(key)}`);
    lines.push(`$env:${key} = ${psQuote(String(value))}`);
  }
  if (options?.cwd) {
    lines.push(`try { Set-Location -LiteralPath ${psQuote(options.cwd)} -ErrorAction Stop } catch { [Console]::Error.WriteLine($_); exit 1 }`);
  }
  return lines;
}

/**
 * `command` (PowerShell) as one script with its env and cwd. Its exit code is
 * the last native program's (`$LASTEXITCODE`), else 1 when its last statement
 * failed, else 0, where plain PowerShell would report 0 after a failing native
 * program. `prelude` runs first (an adapter's own setup, such as loading
 * create-time envs), so the command's env wins over it.
 *
 * `background` starts the command detached through `Win32_Process.Create`: a
 * process that `Start-Process` spawns joins the runner's job object (SSM's does)
 * and dies with it, while one WMI spawns outlives the command, like `nohup … &`.
 */
export function powershellScript(command: string, options?: RunCommandOptions, prelude: readonly string[] = []): string {
  const setup = [...prelude, ...psSetup(options)];
  // Windows PowerShell 5.1 writes redirected stdout in the OEM code page; callers decode UTF-8.
  const lines = ["$ProgressPreference = 'SilentlyContinue'", '[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)', ...setup];
  if (options?.background) {
    const child = [...setup, command].join('\n');
    const commandLine = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -EncodedCommand ${psEncodedCommand(child)}`;
    lines.push(
      `$__csdk = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${psQuote(commandLine)} }`,
      'if ($__csdk.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create failed: $($__csdk.ReturnValue)"); exit 1 }',
      'exit 0',
    );
    return lines.join('\n');
  }
  lines.push(
    '$global:LASTEXITCODE = 0',
    `& {\n${command}\n}`,
    '$__csdk_ok = $?',
    'if ($global:LASTEXITCODE) { exit $global:LASTEXITCODE }',
    'if (-not $__csdk_ok) { exit 1 }',
    'exit 0',
  );
  return lines.join('\n');
}
