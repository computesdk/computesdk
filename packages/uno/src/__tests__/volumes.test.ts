import { afterEach, describe, expect, it, vi } from 'vitest'
import { uno } from '../index'

type Call = { method: string; url: string; body?: any }
type Reply = [number, unknown]

function mockFetch(handlers: Array<(c: Call) => Reply>) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const call: Call = { method: init.method ?? 'GET', url, body: init.body ? JSON.parse(String(init.body)) : undefined }
      calls.push(call)
      const h = handlers.shift()
      if (!h) throw new Error(`unexpected request ${call.method} ${url}`)
      const [status, body] = h(call)
      return new Response(status === 204 || body === undefined ? null : JSON.stringify(body), { status })
    }),
  )
  return calls
}

const api = 'https://api.test'
const vol = (over: Record<string, unknown> = {}) => ({
  id: 7, name: 'bench-vol-x', size_gb: 4, region: 'nl', status: 'ready', box_id: null, mount_path: null,
  created_at: '2026-11-20T00:00:00Z', ...over,
})
const box = { id: 42, name: 'b', status: 'running', provision_state: 'ready', vcpu: 2, ram_mb: 2048, disk_gb: 10, created_at: '2026-11-20T00:00:00Z' }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('volumes', () => {
  it('creates a volume with the default size and returns its id and name', async () => {
    const calls = mockFetch([() => [201, vol()]])
    const v = await uno({ apiKey: 'k', baseUrl: api }).volume!.create({ name: 'bench-vol-x' })
    expect(v).toMatchObject({ id: '7', name: 'bench-vol-x' })
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${api}/api/v1/volumes`, body: { name: 'bench-vol-x', size_gb: 4 } })
  })

  it('falls back to the plan region when the requested region is unavailable', async () => {
    const calls = mockFetch([
      () => [400, { error: 'REGION_UNAVAILABLE', message: 'This region is not available on your plan' }],
      () => [201, vol()],
    ])
    const v = await uno({ apiKey: 'k', baseUrl: api, region: 'us' }).volume!.create({ name: 'bench-vol-x' })
    expect(v).toMatchObject({ id: '7' })
    expect(calls[0].body).toMatchObject({ region: 'us' })
    expect(calls[1].body.region).toBeUndefined()
  })

  it('does not retry other volume errors', async () => {
    const calls = mockFetch([() => [409, { error: 'VOLUME_NAME_TAKEN' }]])
    await expect(uno({ apiKey: 'k', baseUrl: api, region: 'us' }).volume!.create({ name: 'x' })).rejects.toThrow(/VOLUME_NAME_TAKEN/)
    expect(calls).toHaveLength(1)
  })

  it('rounds sizeBytes up to whole GB', async () => {
    const calls = mockFetch([() => [201, vol({ size_gb: 2 })]])
    await uno({ apiKey: 'k', baseUrl: api }).volume!.create({ name: 'v', sizeBytes: 1.5 * 2 ** 30 })
    expect(calls[0].body.size_gb).toBe(2)
  })

  it('mounts volumes at create: the API gets volume id and mount path', async () => {
    const calls = mockFetch([() => [201, box]])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    await compute.instances.create({ volumes: [{ volume: { id: '7', name: 'bench-vol-x' }, mountPath: '/mnt/bench-volume' }] })
    expect(calls[0].body.volumes).toEqual([{ volume: '7', mount_path: '/mnt/bench-volume' }])
  })

  it('accepts a volume given by name', async () => {
    const calls = mockFetch([() => [201, box]])
    await uno({ apiKey: 'k', baseUrl: api }).instances.create({ volumes: [{ volume: 'my-data', mountPath: '/data' }] })
    expect(calls[0].body.volumes).toEqual([{ volume: 'my-data', mount_path: '/data' }])
  })

  it('sends no volumes field without volumes', async () => {
    const calls = mockFetch([() => [201, box]])
    await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    expect(calls[0].body.volumes).toBeUndefined()
  })

  it('gets by id, falls back to name, and returns null when absent', async () => {
    const calls = mockFetch([
      () => [200, vol()],
      () => [404, { error: 'VOLUME_NOT_FOUND' }],
      () => [200, { volumes: [vol({ id: 9, name: '123' })] }],
      () => [200, { volumes: [] }],
    ])
    const v = uno({ apiKey: 'k', baseUrl: api }).volume!
    expect(await v.get('7')).toMatchObject({ id: '7' })
    expect(await v.get('123')).toMatchObject({ id: '9', name: '123' })
    expect(await v.get('nope')).toBeNull()
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual([
      `GET ${api}/api/v1/volumes/7`,
      `GET ${api}/api/v1/volumes/123`,
      `GET ${api}/api/v1/volumes`,
      `GET ${api}/api/v1/volumes`,
    ])
  })

  it('deletes by name; a volume a live machine holds fails at once as volumeHeld', async () => {
    const calls = mockFetch([
      () => [200, { volumes: [vol()] }],
      () => [409, { error: 'VOLUME_IN_USE', message: 'the volume is attached to another computer' }],
    ])
    const err = await uno({ apiKey: 'k', baseUrl: api }).volume!.delete('bench-vol-x').catch(e => e)
    expect(err).toMatchObject({ code: 'VOLUME_IN_USE', volumeHeld: true })
    expect(calls.slice(1).map(c => `${c.method} ${c.url}`)).toEqual([`DELETE ${api}/api/v1/volumes/7`])
  })

  it('deletes by name', async () => {
    const calls = mockFetch([
      () => [200, { volumes: [vol()] }],
      () => [204, undefined],
    ])
    await uno({ apiKey: 'k', baseUrl: api }).volume!.delete('bench-vol-x')
    expect(calls.slice(1).map(c => `${c.method} ${c.url}`)).toEqual([`DELETE ${api}/api/v1/volumes/7`])
  })

  it('treats deleting a missing volume as done', async () => {
    mockFetch([() => [200, { volumes: [] }]])
    await expect(uno({ apiKey: 'k', baseUrl: api }).volume!.delete('gone')).resolves.toBeUndefined()
  })

  it('lists volumes', async () => {
    mockFetch([() => [200, { volumes: [vol(), vol({ id: 8, name: 'b' })] }]])
    expect((await uno({ apiKey: 'k', baseUrl: api }).volume!.list!()).map(v => v.id)).toEqual(['7', '8'])
  })
})
