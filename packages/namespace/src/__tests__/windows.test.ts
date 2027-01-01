import { afterEach, describe, expect, it, vi } from 'vitest';
import { namespace, namespaceMetadata } from '../index';

// How a Namespace Windows create can go wrong, each covered below:
// - it sends a container (Namespace containers are Linux only) or `sleep infinity`
// - it keeps the Linux default shape or an arch Windows doesn't run on (arm64)
// - a size class maps to a shape Namespace doesn't sell on Windows, or below its memory floor
// - commands on Windows target the Linux container or go through `sh`
// - arguments reach the Windows command line unencoded, so quotes break them
// - create-time envs are dropped, or override a command's own env
// - a Windows instance looked up by id is treated as Linux
// - Linux-only options (image, volumes, snapshots, Docker socket) are silently ignored
// - a command too long for a Windows command line is sent anyway
// - the framework hands a Windows instance the POSIX filesystem

const ENDPOINT = 'https://cmd.example.com';

function mockFetch(describe?: Record<string, unknown>, stdout = 'ok') {
  const calls: Array<{ url: string; body: any }> = [];
  const spy = vi.fn(async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), body });
    const path = String(url);
    const json = path.endsWith('/DescribeInstance')
      ? { metadata: { instanceId: 'win-1', ...describe }, extendedMetadata: { commandServiceEndpoint: ENDPOINT } }
      : path.endsWith('/RunCommandSync')
        ? { stdout: Buffer.from(stdout).toString('base64'), stderr: '', exitCode: 0 }
        : { metadata: { instanceId: 'win-1' }, extendedMetadata: { commandServiceEndpoint: ENDPOINT } };
    return { ok: true, json: async () => json } as any;
  });
  vi.stubGlobal('fetch', spy);
  return calls;
}

const createCall = (calls: Array<{ url: string; body: any }>) => calls.find((c) => c.url.endsWith('/CreateInstance'))!;
const commandCalls = (calls: Array<{ url: string; body: any }>) => calls.filter((c) => c.url.endsWith('/RunCommandSync'));

/** The PowerShell script a RunCommand carries as `-EncodedCommand`. */
function script(call: { body: any }): string {
  const argv: string[] = call.body.command.command;
  expect(argv.slice(0, 6)).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand']);
  return Buffer.from(argv[6]!, 'base64').toString('utf16le');
}

describe('namespace Windows', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('declares Windows in the adapter and metadata, first when the config is a Windows one', () => {
    expect(namespace({ token: 't' }).os.resolve('windows')).toMatchObject({
      status: 'supported',
      nativeOptions: { instanceOptions: { shape: { os: 'windows', machine_arch: 'amd64' } } },
    });
    expect(namespaceMetadata({ os: 'windows' }).os.list()).toEqual(['windows', 'linux', 'macos']);
  });

  it('creates a bare Windows machine: no container, amd64, the 4x8 default shape, labelled Windows', async () => {
    const calls = mockFetch();
    const sandbox = await namespace({ token: 't' }).instances.create({ os: 'windows' });
    const body = createCall(calls).body;
    expect(body.shape).toEqual({ virtual_cpu: 4, memory_megabytes: 8192, machine_arch: 'amd64', os: 'windows' });
    expect(body).not.toHaveProperty('containers');
    expect(body.labels).toContainEqual({ name: 'computesdk-os', value: 'windows' });
    expect(body.deadline).toBeTruthy();
    expect((sandbox.getInstance() as { os?: string }).os).toBe('windows');
  });

  it('maps a size class to the smallest Windows shape in the class', async () => {
    const calls = mockFetch();
    await namespace({ token: 't' }).instances.create({ os: 'windows', sizeClass: 'lg' });
    expect(createCall(calls).body.shape).toEqual({ virtual_cpu: 4, memory_megabytes: 8192, machine_arch: 'amd64', os: 'windows' });
    const provider = namespace({ token: 't' });
    expect(provider.sizes.resolve('xs', { os: 'windows' } as never)).toMatchObject({ status: 'supported', resolved: { vcpus: 1, memoryMiB: 2048 } });
    expect(provider.sizes.resolve('3xl', { os: 'windows' } as never)).toMatchObject({ status: 'supported', resolved: { vcpus: 32, memoryMiB: 65536 } });
    await expect(provider.instances.create({ os: 'windows', instanceOptions: { shape: { machine_arch: 'arm64' } }, sizeClass: 'md' }))
      .rejects.toMatchObject({ name: 'InstanceOsError', code: 'conflict' });
  });

  it('runs commands on the machine itself, as encoded PowerShell with the create-time envs loaded first', async () => {
    const calls = mockFetch();
    const sandbox = await namespace({ token: 't' }).instances.create({ os: 'windows' });
    const result = await sandbox.runCommand('Write-Output "it\'s $env:NAME"', { env: { NAME: "o'brien" }, cwd: 'C:\\work' });

    expect(result.stdout).toBe('ok');
    const [call] = commandCalls(calls);
    expect(call!.body).not.toHaveProperty('targetContainerName');
    expect(call!.body.command).not.toHaveProperty('envVars');
    const ps = script(call!);
    expect(ps.indexOf('env.ps1')).toBeLessThan(ps.indexOf("$env:NAME = 'o''brien'"));
    expect(ps).toContain("Set-Location -LiteralPath 'C:\\work'");
    expect(ps).toContain('& {\nWrite-Output "it\'s $env:NAME"\n}');
  });

  it('writes create-time envs to a PowerShell file every command dot-sources', async () => {
    const calls = mockFetch();
    // A bad name is refused before CreateInstance, so no billed machine is left behind.
    await expect(namespace({ token: 't' }).instances.create({ os: 'windows', envs: { API_KEY: "s3cr'et", 'bad-name': 'x' } }))
      .rejects.toThrow(/env names must be identifiers, not "bad-name"/);
    expect(calls.filter((c) => c.url.endsWith('/CreateInstance'))).toHaveLength(0);
    expect(commandCalls(calls)).toHaveLength(0);

    const ok = mockFetch();
    await namespace({ token: 't' }).instances.create({ os: 'windows', envs: { API_KEY: "s3cr'et" } });
    const write = script(commandCalls(ok)[0]!);
    const body = /FromBase64String\('([^']+)'\)/.exec(write)![1]!;
    expect(Buffer.from(body, 'base64').toString('utf8')).toBe("$env:API_KEY = 's3cr''et'");
    expect(write).toContain("Join-Path $d 'env.ps1'");
  });

  it('refuses a command too long for a Windows command line', async () => {
    mockFetch();
    const sandbox = await namespace({ token: 't' }).instances.create({ os: 'windows' });
    await expect(sandbox.runCommand(`Write-Output '${'x'.repeat(20_000)}'`)).rejects.toThrow(/too long for a Windows command line/);
  });

  it('treats an instance looked up by id as Windows from its label or its shape', async () => {
    for (const describe of [{ labels: [{ name: 'computesdk-os', value: 'windows' }] }, { shape: { os: 'windows' } }]) {
      const calls = mockFetch(describe);
      const found = await namespace({ token: 't' }).instances.getById('win-1');
      expect((found!.getInstance() as { os?: string }).os).toBe('windows');
      await found!.runCommand('hostname');
      script(commandCalls(calls)[0]!);
    }
  });

  it('refuses Linux-only options on Windows', async () => {
    mockFetch();
    await expect(namespace({ token: 't' }).instances.create({ os: 'windows', image: 'ubuntu:24.04' }))
      .rejects.toThrow(/Namespace Windows instances run no containers, so image is not available on Windows/);
    await expect(namespace({ token: 't' }).instances.create({ os: 'windows', dockerSockPath: '/var/run/docker.sock' }))
      .rejects.toThrow(/dockerSockPath/);
  });

  it('reads files through the PowerShell filesystem', async () => {
    const calls = mockFetch(undefined, Buffer.from('hello').toString('base64'));
    const sandbox = await namespace({ token: 't' }).instances.create({ os: 'windows' });
    expect(await sandbox.filesystem.readFile('C:\\a.txt')).toBe('hello');
    expect(script(commandCalls(calls)[0]!)).toContain('GetUnresolvedProviderPathFromPSPath');
  });

  it('still boots Linux in a container when no OS is named', async () => {
    const calls = mockFetch();
    await namespace({ token: 't' }).instances.create();
    expect(createCall(calls).body.containers).toHaveLength(1);
    expect(createCall(calls).body.shape.os).toBe('linux');
  });
});
