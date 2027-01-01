import { afterEach, describe, expect, it, vi } from 'vitest';
import { namespace, namespaceMetadata } from '../index';

// How a Namespace macOS create can go wrong, each covered below:
// - it sends a container (macOS runs none) or keeps the Linux image and `sleep infinity`
// - it keeps the Linux default shape (2 vCPU / 4 GiB is no Mac shape) or the amd64 arch
// - a size class maps to a shape Namespace doesn't sell on macOS, or to one below the
//   class's memory floor (4x7 as lg, 8x14 as xl, 16x28 as 2xl), or a class with no
//   Mac shape (xs-md, 3xl) silently boots a different one
// - commands on a Mac target the Linux container, can't find `sh` (a Mac's PATH is
//   only /opt/nsc/bin), or lose the caller's own PATH and env
// - create-time envs are dropped on a Mac, where there is no container environment
// - create-time envs override a command's own env (or its PATH), when the command's
//   should win as on Linux: Mac PATH, then create-time envs, then the command's own
// - a Mac instance looked up by id is treated as Linux, so its commands go to a container
// - Linux-only options (image, volumes, snapshots, Docker socket, container fields)
//   are silently ignored on a Mac instead of refused
// - metadata declares a different OS list than the adapter
// - sizing reads only the native shape, so a metadata caller passing `os` gets Linux sizes

const ENDPOINT = 'https://cmd.example.com';

function mockFetch(describe?: Record<string, unknown>) {
  const calls: Array<{ url: string; body: any }> = [];
  const spy = vi.fn(async (url: any, init: any) => {
    const body = init?.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: String(url), body });
    const path = String(url);
    const json = path.endsWith('/DescribeInstance')
      ? { metadata: { instanceId: 'mac-1', ...describe }, extendedMetadata: { commandServiceEndpoint: ENDPOINT } }
      : path.endsWith('/RunCommandSync')
        ? { stdout: Buffer.from('Darwin arm64\n').toString('base64'), stderr: '', exitCode: 0 }
        : { metadata: { instanceId: 'mac-1' }, extendedMetadata: { commandServiceEndpoint: ENDPOINT } };
    return { ok: true, json: async () => json } as any;
  });
  vi.stubGlobal('fetch', spy);
  return calls;
}

const createCall = (calls: Array<{ url: string; body: any }>) => calls.find((c) => c.url.endsWith('/CreateInstance'))!;
const commandCalls = (calls: Array<{ url: string; body: any }>) => calls.filter((c) => c.url.endsWith('/RunCommandSync'));

describe('namespace macOS', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('declares Linux, macOS and Windows, the same in metadata and the adapter', () => {
    expect(namespace({ token: 't' }).os.list()).toEqual(['linux', 'macos', 'windows']);
    expect(namespaceMetadata().os.list()).toEqual(['linux', 'macos', 'windows']);
  });

  it('creates a bare Mac: no container, Apple silicon, the 6x14 default shape, labelled macOS', async () => {
    const calls = mockFetch();
    await namespace({ token: 't' }).instances.create({ os: 'macos' });
    const body = createCall(calls).body;
    expect(body.containers).toBeUndefined();
    expect(body.shape).toEqual({ os: 'macos', machine_arch: 'arm64', virtual_cpu: 6, memory_megabytes: 14 * 1024 });
    expect(body.labels).toContainEqual({ name: 'computesdk-os', value: 'macos' });
  });

  it.each([
    ['lg', 6, 14],
    ['xl', 12, 28],
    ['2xl', 16, 56],
  ] as const)('maps %s to the %dx%d Mac shape', async (sizeClass, cpus, gib) => {
    const calls = mockFetch();
    const provider = namespace({ token: 't' });
    expect(provider.sizes.resolve(sizeClass, { os: 'macos' })).toMatchObject({ status: 'supported', resolved: { vcpus: cpus, memoryMiB: gib * 1024 } });
    await provider.instances.create({ os: 'macos', sizeClass });
    expect(createCall(calls).body.shape).toEqual({ os: 'macos', machine_arch: 'arm64', virtual_cpu: cpus, memory_megabytes: gib * 1024 });
  });

  it.each(['xs', 'sm', 'md', '3xl'] as const)('refuses %s on a Mac before calling Namespace', async (sizeClass) => {
    const calls = mockFetch();
    const provider = namespace({ token: 't' });
    expect(provider.sizes.resolve(sizeClass, { os: 'macos' }).status).toBe('unsupported');
    expect(namespaceMetadata().sizes.resolve(sizeClass, { os: 'macos' }).status).toBe('unsupported');
    await expect(provider.instances.create({ os: 'macos', sizeClass })).rejects.toMatchObject({ code: 'unsupported' });
    expect(calls).toHaveLength(0);
  });

  it('keeps the caller\'s macOS selectors and labels beside the OS shape', async () => {
    const calls = mockFetch();
    await namespace({ token: 't' }).instances.create({
      os: 'macos',
      sizeClass: 'xl',
      instanceOptions: { labels: [{ name: 'team', value: 'ios' }], shape: { selectors: [{ name: 'macos.version', value: '26.x' }] } },
    } as any);
    const body = createCall(calls).body;
    expect(body.shape).toMatchObject({ os: 'macos', virtual_cpu: 12, selectors: [{ name: 'macos.version', value: '26.x' }] });
    expect(body.labels).toEqual(expect.arrayContaining([{ name: 'team', value: 'ios' }, { name: 'computesdk-os', value: 'macos' }]));
  });

  it('runs commands on the Mac itself, through /bin/sh with a usable PATH', async () => {
    const calls = mockFetch();
    const provider = namespace({ token: 't' });
    const sandbox = await provider.sandbox.create({ os: 'macos' });
    const result = await sandbox.runCommand('uname -sm');
    expect(result.stdout).toBe('Darwin arm64\n');
    const sent = commandCalls(calls).at(-1)!;
    expect(sent.url).toBe(`${ENDPOINT}/namespace.cloud.compute.v1beta.CommandService/RunCommandSync`);
    expect(sent.body.targetContainerName).toBeUndefined();
    expect(sent.body.command.command.slice(0, 2)).toEqual(['/bin/sh', '-c']);
    const path = sent.body.command.envVars.find((v: { name: string }) => v.name === 'PATH');
    expect(path.value.split(':')).toEqual(expect.arrayContaining(['/opt/homebrew/bin', '/usr/bin', '/bin']));
  });

  it('keeps a caller\'s own PATH and env on a Mac command, set after the create-time envs load', async () => {
    const calls = mockFetch();
    const provider = namespace({ token: 't' });
    const sandbox = await provider.sandbox.create({ os: 'macos' });
    await sandbox.runCommand('echo $FOO', { env: { FOO: "b'ar", PATH: '/custom/bin' } });
    const command = commandCalls(calls).at(-1)!.body.command;
    // Only the Mac's default PATH rides as process env; the command's own env is
    // exported in the shell line, after the env file, so it wins.
    expect(command.envVars).toEqual([{ name: 'PATH', value: expect.stringContaining('/opt/homebrew/bin') }]);
    const line: string = command.command[2];
    const prelude = line.indexOf('.computesdk/env');
    expect(prelude).toBeGreaterThan(-1);
    expect(line.indexOf(`export FOO='b'\\''ar';`)).toBeGreaterThan(prelude);
    expect(line.indexOf("export PATH='/custom/bin';")).toBeGreaterThan(prelude);
    expect(line.endsWith('echo $FOO')).toBe(true);
  });

  it('refuses a command env name the Mac shell can\'t export', async () => {
    mockFetch();
    const sandbox = await namespace({ token: 't' }).sandbox.create({ os: 'macos' });
    await expect(sandbox.runCommand('true', { env: { 'BAD-NAME': 'x' } })).rejects.toThrow(/BAD-NAME/);
  });

  it('writes create-time envs to the Mac and loads them before every command', async () => {
    const calls = mockFetch();
    const provider = namespace({ token: 't' });
    const sandbox = await provider.sandbox.create({ os: 'macos', envs: { API_URL: 'https://x', QUOTE: "it's" } });
    const write = commandCalls(calls)[0].body.command.command.join(' ');
    expect(write).toContain('.computesdk/env');
    expect(write).toContain("API_URL='https://x'");
    await sandbox.runCommand('echo $API_URL');
    const line = commandCalls(calls).at(-1)!.body.command.command[2];
    expect(line).toMatch(/\. "\$HOME\/\.computesdk\/env"/);
    expect(line.endsWith('echo $API_URL')).toBe(true);
  });

  it('refuses a create-time env name a shell can\'t export before creating the Mac', async () => {
    const calls = mockFetch();
    await expect(namespace({ token: 't' }).instances.create({ os: 'macos', envs: { 'MY-VAR': 'x' } }))
      .rejects.toThrow(/env names must be identifiers, not "MY-VAR"/);
    expect(calls.filter((c) => c.url.endsWith('/CreateInstance'))).toHaveLength(0);
  });

  it('treats an instance looked up by id as a Mac when it is labelled one', async () => {
    const calls = mockFetch({ labels: [{ name: 'computesdk-os', value: 'macos' }] });
    const provider = namespace({ token: 't' });
    const found = await provider.sandbox.getById('mac-1');
    await found!.runCommand('uname');
    expect(commandCalls(calls).at(-1)!.body.targetContainerName).toBeUndefined();
  });

  it('treats an instance looked up by id as a Mac from its shape', async () => {
    const calls = mockFetch({ shape: { os: 'macos', machineArch: 'arm64' } });
    const provider = namespace({ token: 't' });
    const found = await provider.sandbox.getById('mac-1');
    await found!.runCommand('uname');
    expect(commandCalls(calls).at(-1)!.body.targetContainerName).toBeUndefined();
  });

  it('still sends Linux commands into the container', async () => {
    const calls = mockFetch();
    const provider = namespace({ token: 't' });
    const sandbox = await provider.sandbox.create({});
    await sandbox.runCommand('uname');
    const sent = commandCalls(calls).at(-1)!.body;
    expect(sent.targetContainerName).toBe('main-container');
    expect(sent.command.command.slice(0, 2)).toEqual(['sh', '-c']);
    expect(createCall(calls).body.containers).toHaveLength(1);
  });

  it.each([
    ['image', { image: 'node:22' }],
    ['dockerSockPath', { dockerSockPath: '/var/run/docker.sock' }],
    ['snapshotVolume', { snapshotVolume: true }],
    ['containerOptions', { containerOptions: { nsc_state_path: '/x' } }],
  ])('refuses the Linux-only %s on a Mac before calling Namespace', async (_name, extra) => {
    const calls = mockFetch();
    await expect(namespace({ token: 't' }).instances.create({ os: 'macos', ...extra } as any)).rejects.toThrow(/macOS/);
    expect(calls.filter((c) => c.url.endsWith('/CreateInstance'))).toHaveLength(0);
  });
});
