import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ec2Firecrab, ec2FirecrabLifetime } from '../index';

// firecrab VMs have no TTL (self-hosted), so `timeout` is never sent; commands
// are killed only when the caller (or config.timeout) asks; pause keeps RAM.
const mocks = vi.hoisted(() => ({ runSshCommand: vi.fn() }));
vi.mock('../ssh.js', () => ({ runSshCommand: mocks.runSshCommand }));

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const vm = (state: string) => ({ id: 'vm-1', name: 'csdk-fc-x', state, ipv4: '10.0.0.2' });

describe('ec2-firecrab lifetime', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    for (const name of ['EC2_FIRECRAB_API_URL', 'EC2_FIRECRAB_SSH_TARGET', 'EC2_FIRECRAB_SSH_TARGETS', 'EC2_FIRECRAB_MICRO_NETWORK', 'EC2_FIRECRAB_MICRO_NETWORK_ID']) {
      vi.stubEnv(name, '');
    }
    fetchMock.mockReset();
    mocks.runSshCommand.mockReset().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, durationMs: 1 });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  async function create(config: Record<string, unknown> = {}, options?: Record<string, unknown>) {
    fetchMock
      .mockResolvedValueOnce(json({ id: 'vm-1' }, 201))
      .mockResolvedValueOnce(json({}))
      .mockResolvedValueOnce(json(vm('running')));
    const provider = ec2Firecrab({ apiUrl: 'http://127.0.0.1:5523', microNetworkId: 'net-1', ...config });
    return provider.instances.create(options as never);
  }

  it('declares unbounded, not extendable, with memory-preserving pause', () => {
    expect(ec2FirecrabLifetime).toEqual({ unbounded: true });
    const provider = ec2Firecrab({});
    expect(provider.instances.lifetime).toEqual({ unbounded: true, extendable: false });
    expect(provider.sandbox.pause).toEqual({ memory: true });
  });

  it('sends no lifetime field for a long timeout and reports none in getInfo', async () => {
    const instance = await create({}, { timeout: 72 * 3_600_000 });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(Object.keys(body).sort()).toEqual(['cpu', 'diskGb', 'microNetworkId', 'name', 'ram', 'template']);
    expect((await instance.getInfo()).timeout).toBe(0);
  });

  it('kills a command only when given a timeout', async () => {
    const instance = await create();
    fetchMock.mockImplementation(async () => new Response('KEY'));
    await instance.runCommand('sleep 1');
    expect(mocks.runSshCommand.mock.calls[0][0].timeoutMs).toBeUndefined();
    await instance.runCommand('sleep 1', { timeout: 5_000 });
    expect(mocks.runSshCommand.mock.calls[1][0].timeoutMs).toBe(5_000);
    mocks.runSshCommand.mockResolvedValueOnce({ stdout: '', stderr: 'timed out', exitCode: 124, durationMs: 1 });
    expect((await instance.runCommand('sleep 9', { timeout: 1_000 })).exitCode).toBe(124);
  });

  it('uses config.timeout as the default command timeout when set', async () => {
    const instance = await create({ timeout: 60_000 });
    fetchMock.mockImplementation(async () => new Response('KEY'));
    await instance.runCommand('sleep 1');
    expect(mocks.runSshCommand.mock.calls[0][0].timeoutMs).toBe(60_000);
  });

  it('pauses and resumes through the firecrab API, waiting for each state', async () => {
    const instance = await create();
    fetchMock.mockReset()
      .mockResolvedValueOnce(json(vm('pausing')))
      .mockResolvedValueOnce(json(vm('pausing')))
      .mockResolvedValueOnce(json(vm('paused')))
      .mockResolvedValueOnce(json(vm('resuming')))
      .mockResolvedValueOnce(json(vm('running')));
    await instance.pause!();
    await instance.resume!();
    expect(fetchMock.mock.calls.map(([url, init]) => `${init?.method ?? 'GET'} ${url}`)).toEqual([
      'POST http://127.0.0.1:5523/api/vms/vm-1/pause',
      'GET http://127.0.0.1:5523/api/vms/vm-1',
      'GET http://127.0.0.1:5523/api/vms/vm-1',
      'POST http://127.0.0.1:5523/api/vms/vm-1/resume',
      'GET http://127.0.0.1:5523/api/vms/vm-1',
    ]);
  });
});
