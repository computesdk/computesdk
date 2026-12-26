import { afterEach, describe, expect, it, vi } from 'vitest'
import { compute } from 'computesdk'
import { runProviderTestSuite } from '@computesdk/test-utils'
import { dedalus } from '../index'

runProviderTestSuite({
  name: 'dedalus',
  provider: dedalus(),
  supportsFilesystem: true,
  supportsPauseResume: true,
  supportsGetUrl: true,
  failFastOnCreateError: true,
  skipIntegration: process.env.RUN_INTEGRATION !== '1' || !process.env.DEDALUS_API_KEY,
})

const machine_id = '017f22e2-79b0-7cc3-98c4-dc0c0c07398f'
const root = '/v1/machines'
const path = root + '/' + machine_id
const running = { machine_id, status: { phase: 'running', last_transition_at: '2026-01-01T00:00:00Z' } }
const provider = () => dedalus({ apiKey: 'test-only' })

// Exercise the real SDK's serialization, routing and pagination without a network.
function mockApi(...responses: unknown[]) {
  const requests: { method: string, path: string, body?: unknown }[] = []
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    requests.push({
      method: init.method ?? 'GET', path: url.pathname + url.search,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    })
    const next = responses.shift()
    if (next === undefined) return Response.json({ message: 'Unexpected request' }, { status: 400 })
    return next instanceof Response ? next : Response.json(next)
  })
  return requests
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe('Dedalus API adapter', () => {
  it('routes a standard size to Dedalus and reports command results', async () => {
    const calls = mockApi({ machine_id }, running, running,
      { execution_id: 'job', status: 'queued', retry_after_ms: 1 },
      { status: 'failed', exit_code: 17 }, { stdout: 'hello', stderr: 'error' }, {})
    compute.setConfig({ providers: [provider()], fallbackOnError: false })
    const vm = await compute.instances.create({ provider: 'dedalus', sizeClass: 'md', envs: { A: 'one' } })
    expect(vm.provider).toBe('dedalus')
    expect(calls[0].body).toEqual({ vcpu: 2, memory_mib: 4096, storage_gib: 10, autosleep: '300s' })
    expect(await vm.getInfo()).toMatchObject({ id: machine_id, status: 'running' })
    const command = 'echo "$A" && exit 17'
    const result = await vm.runCommand(command, { cwd: '/tmp', env: { A: '$HOME' }, timeout: 8000 })
    expect(calls[3].body).toEqual({ command: ['/bin/bash', '-c', command], cwd: '/tmp', env: { A: '$HOME' }, timeout_ms: 8000 })
    expect(calls[5].path).toBe(path + '/executions/job/output')
    expect(result).toMatchObject({ stdout: 'hello', stderr: 'error', exitCode: 17 })
    await vm.destroy()
    expect(calls[6]).toMatchObject({ method: 'DELETE', path })
  })

  it('keeps pinned creates on Dedalus and permits unpinned fallback after a billing rejection', async () => {
    const denied = () => Response.json({ message: 'credit unavailable' }, { status: 402 })
    mockApi(denied(), denied())
    const create = vi.fn().mockResolvedValue({ instanceId: 'fallback-id', provider: 'backup' })
    const backup = { name: 'backup', instances: { create, getById: vi.fn(), destroy: vi.fn() } }
    compute.setConfig({ providers: [provider(), backup], providerStrategy: 'priority', fallbackOnError: true })
    await expect(compute.instances.create({ provider: 'dedalus' })).rejects.toMatchObject({ status: 402 })
    expect(create).not.toHaveBeenCalled()
    expect((await compute.instances.create()).provider).toBe('backup')
    expect(create).toHaveBeenCalledOnce()
  })

  it('propagates timeouts and refuses partial output from the filesystem fallback', async () => {
    mockApi(running, { status: 'failed', error_code: 'execution_timed_out' },
      { status: 'succeeded', exit_code: 0, execution_id: 'job' }, { stdout_truncated: true })
    const vm = await provider().instances.getById(machine_id)
    expect((await vm!.runCommand('sleep 10', { timeout: 100 })).exitCode).toBe(124)
    await expect(vm!.filesystem.readFile('/tmp/file')).rejects.toThrow('truncated')
  })

  it('cleans up a failed boot but never deletes on a rejected create', async () => {
    const calls = mockApi({ machine_id }, { status: { phase: 'failed' } }, {},
      Response.json({ message: 'credit unavailable' }, { status: 402 }))
    const p = provider()
    await expect(p.instances.create()).rejects.toThrow('failed')
    await expect(p.instances.create()).rejects.toMatchObject({ status: 402 })
    expect(calls.map(c => c.method)).toEqual(['POST', 'GET', 'DELETE', 'POST'])
  })

  it('waits for sleep and wake, and requests only a private URL by default', async () => {
    const calls = mockApi(running, {}, { status: { phase: 'sleeping' } }, {}, running,
      { items: [] }, { visibility: 'private', url: 'https://example.org/' },
      { items: [{ port: 3000, visibility: 'private', url: 'https://example.org/' }] })
    const vm = await provider().instances.getById(machine_id)
    await vm!.pause!()
    await vm!.resume!()
    expect(calls.map(c => c.path)).toEqual([path, path + '/sleep', path, path + '/wake', path])
    expect(await vm!.getUrl({ port: 3000 })).toBe('https://example.org/')
    expect(calls[6].body).toEqual({ port: 3000, visibility: 'private' })
    await expect(vm!.getUrl({ port: 3000, public: true })).rejects.toThrow('visibility')
  })

  it('paginates, handles missing machines and surfaces authorization failures', async () => {
    const calls = mockApi({ items: [running], next_cursor: 'next' }, { items: [{ machine_id: 'other' }] },
      Response.json({}, { status: 404 }), Response.json({}, { status: 403 }))
    const p = provider()
    expect((await p.instances.list()).map(vm => vm.instanceId)).toEqual([machine_id, 'other'])
    expect(calls[1].path).toBe(root + '?cursor=next')
    expect(await p.instances.getById(machine_id)).toBeNull()
    await expect(p.instances.getById(machine_id)).rejects.toMatchObject({ status: 403 })
  })

  it('rejects missing credentials and unsupported operations before provisioning', async () => {
    const calls = mockApi()
    vi.stubEnv('DEDALUS_API_KEY', '')
    await expect(dedalus().instances.create()).rejects.toThrow('DEDALUS_API_KEY')
    await expect(provider().instances.create({ snapshotId: 'snapshot' })).rejects.toThrow('snapshots')
    await expect(provider().instances.create({ egress: 'deny-all' })).rejects.toThrow('egress')
    expect(calls).toHaveLength(0)
  })
})
