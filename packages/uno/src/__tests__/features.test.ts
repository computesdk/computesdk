import { afterEach, describe, expect, it, vi } from 'vitest'
import { UnoClient } from '../client'
import { uno } from '../index'

type Call = { method: string; url: string; body?: any; raw?: Uint8Array }
type Reply = [number, unknown] | [number, unknown, Record<string, string>]

/**
 * A scripted fetch: each handler gets the call and returns [status, body, headers?].
 * A Uint8Array body is sent as-is (file bytes); a string as text; anything else as JSON.
 * Unless `memorySnapshots` is set the API has none: those calls get an unknown
 * route's 404 and are not in `calls`.
 */
function mockFetch(handlers: Array<(c: Call) => Reply | Promise<Reply>>, opts: { memorySnapshots?: boolean } = {}) {
  const calls: Call[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      if (!opts.memorySnapshots && url.includes('/memory-snapshots')) return new Response('404 page not found\n', { status: 404 })
      const raw = init.body instanceof Uint8Array ? init.body : undefined
      const call: Call = { method: init.method ?? 'GET', url, raw, body: init.body && !raw ? JSON.parse(String(init.body)) : undefined }
      calls.push(call)
      const h = handlers.shift()
      if (!h) throw new Error(`unexpected request ${call.method} ${url}`)
      const [status, body, headers] = await h(call)
      const payload = body instanceof Uint8Array || typeof body === 'string' ? body : body === undefined ? '' : JSON.stringify(body)
      return new Response(status === 204 ? null : (payload as BodyInit), { status, headers })
    }),
  )
  return calls
}

const box = (over: Record<string, unknown> = {}) => ({
  id: 42,
  name: 'b',
  status: 'running',
  provision_state: 'ready',
  vcpu: 2,
  ram_mb: 2048,
  disk_gb: 10,
  created_at: '2026-11-13T00:00:00Z',
  ...over,
})
const ok = (stdout = '', exit_code = 0): Reply => [200, { status: 'finished', exit_code, stdout, stderr: '' }]
const api = 'https://api.test'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('pause and resume', () => {
  it('pauses in memory, resumes with wake and declares that memory survives', async () => {
    const calls = mockFetch([() => [201, box()], () => [200, { status: 'paused_ram' }], () => [200, { status: 'running' }]])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect(compute.instances.pause).toEqual({ memory: true })
    const sandbox = await compute.instances.create()
    await sandbox.pause!()
    await sandbox.resume!()
    expect(calls.slice(1).map(c => `${c.method} ${c.url}`)).toEqual([
      `POST ${api}/api/v1/boxes/42/sleep?mode=ram&ram_s=300`,
      `POST ${api}/api/v1/boxes/42/wake`,
    ])
  })

  it('keeps the machine in memory as long as pauseInMemoryS says, or sleeps it on disk with 0', async () => {
    const calls = mockFetch([() => [201, box()], () => [200, { status: 'paused_ram' }], () => [201, box()], () => [200, { status: 'sleeping' }]])
    await (await uno({ apiKey: 'k', baseUrl: api, pauseInMemoryS: 30 }).instances.create()).pause!()
    await (await uno({ apiKey: 'k', baseUrl: api, pauseInMemoryS: 0 }).instances.create()).pause!()
    expect(calls[1].url).toBe(`${api}/api/v1/boxes/42/sleep?mode=ram&ram_s=30`)
    expect(calls[3].url).toBe(`${api}/api/v1/boxes/42/sleep`)
  })

  it('sleeps on disk when the API refuses pause in memory', async () => {
    const calls = mockFetch([() => [201, box()], () => [400, { error: 'INVALID_SLEEP_MODE' }], () => [200, { status: 'sleeping' }]])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await sandbox.pause!()
    expect(calls.slice(1).map(c => c.url)).toEqual([`${api}/api/v1/boxes/42/sleep?mode=ram&ram_s=300`, `${api}/api/v1/boxes/42/sleep`])
  })

  it('does not hide a real pause failure behind a disk sleep', async () => {
    mockFetch([() => [201, box()], () => [404, { error: 'NOT_FOUND' }]])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await expect(sandbox.pause!()).rejects.toThrow(/NOT_FOUND/)
  })

  it('waits out BOX_BUSY instead of failing the pause', async () => {
    const calls = mockFetch([
      () => [201, box()],
      () => [409, { error: 'BOX_BUSY' }],
      () => [409, { error: 'BOX_BUSY' }],
      () => [200, { status: 'sleeping' }],
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await sandbox.pause!()
    expect(calls.filter(c => c.url.includes('/sleep'))).toHaveLength(3)
  })
})

describe('snapshots', () => {
  it('flushes the disk, copies it into a sleeping snapshot machine and returns its id', async () => {
    const calls = mockFetch([
      () => ok(),
      c => [201, { boxes: [box({ id: 77, name: c.body.name, status: 'provisioning', provision_state: 'pending' })] }],
      () => [200, box({ id: 77, name: 'computesdk-snapshot-x', clone_of: 42 })],
      () => [200, { status: 'sleeping' }],
    ])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect(compute.snapshot!.capabilities).toMatchObject({ scope: 'rootfs', memory: false, destroysSource: false, fork: true })
    const snap = await compute.snapshot!.create('42', { name: 'before tests' })
    expect(calls[0]).toMatchObject({ method: 'POST', url: `${api}/api/v1/boxes/42/run`, body: { cmd: 'sync' } })
    expect(calls[1]).toMatchObject({ method: 'POST', url: `${api}/api/v1/boxes/42/clone`, body: { count: 1 } })
    expect(calls[1].body.name).toMatch(/^computesdk-snapshot-42-[0-9a-f]{12}-before tests$/)
    expect(calls[2]).toMatchObject({ method: 'GET', url: `${api}/api/v1/boxes/77` })
    expect(calls[3]).toMatchObject({ method: 'POST', url: `${api}/api/v1/boxes/77/sleep` })
    expect(snap).toMatchObject({ id: '77', provider: 'uno', metadata: { sourceInstanceId: '42' } })
  })

  it('copies the disk without starting the copy where the API can', async () => {
    const calls = mockFetch([
      () => ok(),
      c => [201, { boxes: [box({ id: 77, name: c.body.name, status: 'stopped', provision_state: 'ready', clone_of: 42 })] }],
    ])
    const snap = await uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42')
    expect(calls).toHaveLength(2)
    expect(calls[1]).toMatchObject({ method: 'POST', url: `${api}/api/v1/boxes/42/clone`, body: { count: 1, start: false } })
    expect(snap).toMatchObject({ id: '77', metadata: { sourceInstanceId: '42' } })
  })

  it('waits for an adopted copy that is still being made', async () => {
    const calls = mockFetch([
      () => ok(),
      () => {
        throw new TypeError('fetch failed')
      },
      () => [200, { boxes: [box({ id: 77, name: calls[1].body.name, status: 'provisioning', provision_state: 'pending', created_at: new Date().toISOString() })] }],
      () => [200, box({ id: 77, status: 'stopped', provision_state: 'ready' })],
    ])
    const snap = await uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42')
    expect(snap.id).toBe('77')
    expect(calls.map(c => `${c.method} ${c.url.replace(api, '')}`)).toEqual([
      'POST /api/v1/boxes/42/run',
      'POST /api/v1/boxes/42/clone',
      'GET /api/v1/boxes',
      'GET /api/v1/boxes/77',
    ])
  })

  it('restores many instances from one snapshot at once', async () => {
    const pending: Array<() => void> = []
    let n = 0
    const clone = (): Promise<Reply> =>
      new Promise(resolve => pending.push(() => resolve([201, { boxes: [box({ id: 100 + ++n })] }])))
    const calls = mockFetch([
      () => ok(),
      () => [201, { boxes: [box({ id: 77, name: 'computesdk-snapshot-x', status: 'stopped', provision_state: 'ready' })] }],
      clone,
      clone,
      clone,
    ])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    const snap = await compute.snapshot!.create('42')
    const forks = Promise.all([1, 2, 3].map(() => compute.instances.create({ snapshotId: snap.id })))
    // All three copies are asked for before the first one is answered.
    await vi.waitFor(() => expect(pending).toHaveLength(3))
    pending.forEach(resolve => resolve())
    expect((await forks).map(f => f.instanceId).sort()).toEqual(['101', '102', '103'])
    expect(calls.slice(2).every(c => c.url === `${api}/api/v1/boxes/77/clone`)).toBe(true)
  })

  it('deletes the half-made snapshot machine when its start fails', async () => {
    const calls = mockFetch([
      () => ok(),
      () => [201, { boxes: [box({ id: 77, name: 'computesdk-snapshot-x', status: 'provisioning', provision_state: 'pending' })] }],
      () => [200, box({ id: 77, status: 'error', provision_state: 'failed', provision_error: 'disk' })],
      () => [200, { status: 'deleted' }],
    ])
    await expect(uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42')).rejects.toThrow(/failed to start/)
    expect(calls[3]).toMatchObject({ method: 'DELETE', url: `${api}/api/v1/boxes/77?purge=now` })
  })

  it('creates an instance from a snapshot it made without looking it up first', async () => {
    const calls = mockFetch([
      () => ok(),
      () => [201, { boxes: [box({ id: 77, name: 'computesdk-snapshot-x' })] }],
      () => [200, { status: 'sleeping' }],
      c => [201, { boxes: [box({ id: 78, name: c.body.name, status: 'provisioning', provision_state: 'pending' })] }],
      () => [200, box({ id: 78 })],
      () => ok('hi\n'),
    ])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    const snap = await compute.snapshot!.create('42')
    const restored = await compute.instances.create({ snapshotId: snap.id, envs: { A: '1' } })
    expect(restored.instanceId).toBe('78')
    expect(calls[3]).toMatchObject({ method: 'POST', url: `${api}/api/v1/boxes/77/clone`, body: { count: 1 } })
    await restored.runCommand('echo hi')
    expect(calls[5]).toMatchObject({ url: `${api}/api/v1/boxes/78/run`, body: { env: { A: '1' } } })
  })

  it('forks a live machine by id: flushes it first', async () => {
    const calls = mockFetch([
      () => [200, box({ id: 42 })],
      () => ok(),
      () => [201, { boxes: [box({ id: 79 })] }],
    ])
    const fork = await uno({ apiKey: 'k', baseUrl: api }).instances.create({ snapshotId: '42' })
    expect(fork.instanceId).toBe('79')
    expect(calls.map(c => `${c.method} ${c.url.replace(api, '')}`)).toEqual([
      'GET /api/v1/boxes/42',
      'POST /api/v1/boxes/42/run',
      'POST /api/v1/boxes/42/clone',
    ])
  })

  it('puts a sleeping machine back to sleep when the flush before a fork fails', async () => {
    const calls = mockFetch([
      () => [200, box({ id: 42, status: 'sleeping' })],
      () => ok('', 1),
      () => [200, { status: 'sleeping' }],
    ])
    await expect(uno({ apiKey: 'k', baseUrl: api }).instances.create({ snapshotId: '42' })).rejects.toThrow(/sync exited 1/)
    expect(calls.map(c => `${c.method} ${c.url.replace(api, '')}`)).toEqual([
      'GET /api/v1/boxes/42',
      'POST /api/v1/boxes/42/run',
      'POST /api/v1/boxes/42/sleep',
    ])
  })

  it('lists snapshots apart from instances and refuses to delete a working machine as a snapshot', async () => {
    const boxes = [box({ id: 1, name: 'worker' }), box({ id: 2, name: 'computesdk-snapshot-1-0123456789ab', status: 'sleeping' })]
    mockFetch([
      () => [200, { boxes }],
      () => [200, { boxes }],
      () => [200, { boxes }],
      () => [200, { boxes }],
      () => [200, box({ id: 1, name: 'worker' })],
      () => [200, box({ id: 2, name: 'computesdk-snapshot-1-0123456789ab' })],
      () => [200, { status: 'deleted' }],
    ])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect((await compute.instances.list()).map(i => i.instanceId)).toEqual(['1'])
    expect((await compute.snapshot!.list()).map(s => s.id)).toEqual(['2'])
    expect(await compute.snapshot!.list({ instanceId: '9' })).toEqual([])
    expect((await compute.snapshot!.list({ instanceId: '1' }))[0]).toMatchObject({ id: '2', metadata: { sourceInstanceId: '1' } })
    await expect(compute.snapshot!.delete('1')).rejects.toThrow(/not a snapshot/)
    await expect(compute.snapshot!.delete('2')).resolves.toBeUndefined()
  })
})

describe('memory snapshots', () => {
  const memsnap = (over: Record<string, unknown> = {}) => ({
    id: 7,
    source_box_id: 42,
    name: 'm',
    state: 'ready',
    size_bytes: 1,
    created_at: '2026-12-23T00:00:00Z',
    expires_at: '2026-12-24T00:00:00Z',
    ...over,
  })
  const on = { memorySnapshots: true }
  const full = { scope: 'full' as const }
  const stopped = () => [201, { boxes: [box({ id: 77, name: 'computesdk-snapshot-x', status: 'stopped', provision_state: 'ready' })] }] as Reply
  const paths = (calls: Call[]) => calls.map(c => `${c.method} ${c.url.replace(api, '')}`)

  it('keeps memory and disk, and starts instances from it in one request each', async () => {
    const calls = mockFetch(
      [
        () => ok(),
        c => [201, memsnap({ name: c.body.name })],
        c => [201, { boxes: [box({ id: 78, name: c.body.name })] }],
        c => [201, { boxes: [box({ id: 79, name: c.body.name, status: 'provisioning', provision_state: 'pending' })] }],
        () => [200, box({ id: 79 })],
        () => ok('hi'),
      ],
      on,
    )
    const compute = uno({ apiKey: 'k', baseUrl: api })
    const snap = await compute.snapshot!.create('42', { name: 'before tests, a long name that does not fit', ...full })
    expect(snap).toMatchObject({
      id: 'mem-7',
      provider: 'uno',
      metadata: { sourceInstanceId: '42', memory: true, expiresAt: new Date('2026-12-24T00:00:00Z') },
    })
    // What the API accepts as a snapshot name.
    expect(calls[1].body.name).toMatch(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/)
    const restored = await compute.instances.create({ snapshotId: snap.id, name: 'copy', envs: { A: '1' } })
    expect(restored.instanceId).toBe('78')
    expect(calls[2].body).toEqual({ count: 1, name: expect.stringMatching(/^copy-[0-9a-f]{12}$/) })
    // Not ready within the server's wait: polled like any other machine.
    const second = await compute.instances.create({ snapshotId: snap.id })
    expect(second.instanceId).toBe('79')
    await restored.runCommand('echo hi')
    expect(calls[5]).toMatchObject({ url: `${api}/api/v1/boxes/78/run`, body: { env: { A: '1' } } })
    expect(paths(calls)).toEqual([
      'POST /api/v1/boxes/42/run',
      'POST /api/v1/boxes/42/memory-snapshots',
      'POST /api/v1/memory-snapshots/7/boxes?wait_ready_s=30',
      'POST /api/v1/memory-snapshots/7/boxes?wait_ready_s=30',
      'GET /api/v1/boxes/79?wait_ready_s=5',
      'POST /api/v1/boxes/78/run',
    ])
  })

  it('copies the disk when the API refuses a memory snapshot, and asks again next time', async () => {
    const calls = mockFetch(
      [
        () => ok(),
        () => [409, { error: 'MEMORY_SNAPSHOT_LIMIT' }],
        stopped,
        () => ok(),
        () => [404, { error: 'NOT_FOUND' }],
        stopped,
        () => ok(),
        () => [201, memsnap()],
      ],
      on,
    )
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect((await compute.snapshot!.create('42', full)).id).toBe('77')
    expect((await compute.snapshot!.create('42', full)).id).toBe('77')
    expect((await compute.snapshot!.create('42', full)).id).toBe('mem-7')
    expect(calls[2].url).toBe(`${api}/api/v1/boxes/42/clone`)
  })

  it.each([
    ['an unknown route', [404, '404 page not found\n']],
    ['the web app', [200, '<!doctype html><title>Uno</title>']],
  ] as Array<[string, Reply]>)('stops asking for a machine whose snapshot route answers with %s, and only for it', async (_what, reply) => {
    const snapshots = [memsnap()]
    const calls = mockFetch(
      [
        () => ok(),
        () => reply,
        stopped,
        () => ok(),
        stopped,
        c => [200, c.url.endsWith('/boxes') ? { boxes: [] } : { snapshots }],
        c => [200, c.url.endsWith('/boxes') ? { boxes: [] } : { snapshots }],
        () => ok(),
        () => [201, memsnap({ id: 8, source_box_id: 43 })],
      ],
      on,
    )
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect((await compute.snapshot!.create('42', full)).id).toBe('77')
    expect((await compute.snapshot!.create('42', full)).id).toBe('77')
    expect(calls.filter(c => c.url.includes('/boxes/42/memory-snapshots'))).toHaveLength(1)
    // One machine's older node says nothing about the account: its memory snapshots still list, other machines still get one.
    expect((await compute.snapshot!.list()).map(s => s.id)).toEqual(['mem-7'])
    expect((await compute.snapshot!.create('43', full)).id).toBe('mem-8')
  })

  it.each([undefined, { scope: 'disk' as const }])('never asks for memory unless the caller wants it (%o)', async options => {
    const calls = mockFetch([() => ok(), stopped], on)
    expect((await uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', options)).id).toBe('77')
    expect(paths(calls)).toEqual(['POST /api/v1/boxes/42/run', 'POST /api/v1/boxes/42/clone'])
  })

  it('finds a snapshot whose answer was lost and waits until it is taken', async () => {
    vi.useFakeTimers()
    const calls = mockFetch(
      [
        () => ok(),
        () => {
          throw new TypeError('fetch failed')
        },
        () => [200, { snapshots: [memsnap({ id: 6 })] }],
        () => [503, 'upstream'],
        () => [200, { snapshots: [memsnap({ id: 6 }), memsnap({ name: calls[1].body.name, state: 'creating' })] }],
        () => [200, { snapshots: [memsnap({ name: calls[1].body.name })] }],
      ],
      on,
    )
    const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
    await vi.advanceTimersByTimeAsync(4_000)
    expect((await snap).id).toBe('mem-7')
    expect(calls).toHaveLength(6)
  })

  it.each([
    ['never appears', undefined, 5, undefined],
    ['turns up only on the last look', undefined, 5, 'creating'],
    ['failed', 'failed', 1, 'failed'],
  ] as Array<[string, string | undefined, number, string | undefined]>)(
    'copies the disk when a snapshot whose answer was lost %s, deleting any it left',
    async (_what, state, lookups, last) => {
      vi.useFakeTimers()
      const look = (s: string | undefined) => (): Reply => [200, { snapshots: s ? [memsnap({ name: calls[1].body.name, state: s })] : [] }]
      const calls: Call[] = mockFetch(
        [
          () => ok(),
          () => [502, 'bad gateway'],
          ...Array.from({ length: lookups }, () => look(state)),
          look(last),
          ...(last ? [(): Reply => [204, undefined]] : []),
          stopped,
        ],
        on,
      )
      const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
      await vi.advanceTimersByTimeAsync(10_000)
      expect((await snap).id).toBe('77')
      expect(paths(calls.slice(2 + lookups))).toEqual([
        'GET /api/v1/memory-snapshots',
        ...(last ? ['DELETE /api/v1/memory-snapshots/7'] : []),
        'POST /api/v1/boxes/42/clone',
      ])
    },
  )

  it('uses a snapshot that is ready by the last look', async () => {
    vi.useFakeTimers()
    const look = (state?: string) => (): Reply => [200, { snapshots: state ? [memsnap({ name: calls[1].body.name, state })] : [] }]
    const calls: Call[] = mockFetch([() => ok(), () => [502, 'bad gateway'], ...Array.from({ length: 5 }, () => look()), look('ready')], on)
    const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await snap).id).toBe('mem-7')
    expect(calls).toHaveLength(8)
  })

  it('copies the disk within seconds when every look for a lost snapshot fails', async () => {
    vi.useFakeTimers()
    const calls = mockFetch([() => ok(), ...Array.from({ length: 7 }, () => (): Reply => [503, 'upstream']), stopped], on)
    const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await snap).id).toBe('77')
    expect(calls).toHaveLength(9)
  })

  it.each([
    ['the edge', (): Reply => [524, 'timeout']],
    ['this client', (): Reply => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }],
  ] as Array<[string, () => Reply]>)('after a timeout from %s, keeps looking past a few misses while the API may still be at it', async (_what, timeout) => {
    vi.useFakeTimers()
    const calls: Call[] = mockFetch(
      [
        () => ok(),
        timeout,
        ...Array.from({ length: 30 }, () => (): Reply => [200, { snapshots: [] }]),
        () => [200, { snapshots: [memsnap({ name: calls[1].body.name, state: 'creating' })] }],
        () => [200, { snapshots: [memsnap({ name: calls[1].body.name })] }],
      ],
      on,
    )
    const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
    await vi.advanceTimersByTimeAsync(40_000)
    expect((await snap).id).toBe('mem-7')
    expect(calls).toHaveLength(34)
  })

  it('after a timeout, deletes a snapshot that turns up only after the deadline instead of leaving it', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    let name = ''
    let deadline = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const path = `${init.method} ${url.replace(api, '')}`
      seen.push(path)
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
      if (path.endsWith('/run')) return json(200, { status: 'finished', exit_code: 0, stdout: '', stderr: '' })
      if (path === 'POST /api/v1/boxes/42/memory-snapshots') {
        name = JSON.parse(String(init.body)).name
        deadline = Date.now() + 200_000
        return json(524, {})
      }
      if (path === 'GET /api/v1/memory-snapshots') {
        return json(200, { snapshots: Date.now() > deadline ? [memsnap({ name, state: 'creating' })] : [] })
      }
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      return json(...(stopped() as [number, unknown]))
    }))
    const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
    await vi.advanceTimersByTimeAsync(210_000)
    expect((await snap).id).toBe('77')
    expect(seen.filter(p => p === 'GET /api/v1/memory-snapshots').length).toBeGreaterThan(100)
    expect(seen.slice(-3)).toEqual(['GET /api/v1/memory-snapshots', 'DELETE /api/v1/memory-snapshots/7', 'POST /api/v1/boxes/42/clone'])
  })

  it('gives up on a snapshot that is never done, and deletes it', async () => {
    vi.useFakeTimers()
    const seen: string[] = []
    let name = ''
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      const path = `${init.method} ${url.replace(api, '')}`
      seen.push(path)
      const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
      if (path.endsWith('/run')) return json(200, { status: 'finished', exit_code: 0, stdout: '', stderr: '' })
      if (path === 'POST /api/v1/boxes/42/memory-snapshots') {
        name = JSON.parse(String(init.body)).name
        return json(502, {})
      }
      if (path === 'GET /api/v1/memory-snapshots') return json(200, { snapshots: [memsnap({ name, state: 'creating' })] })
      if (init.method === 'DELETE') return new Response(null, { status: 204 })
      return json(...(stopped() as [number, unknown]))
    }))
    const snap = uno({ apiKey: 'k', baseUrl: api }).snapshot!.create('42', full)
    await vi.advanceTimersByTimeAsync(210_000)
    expect((await snap).id).toBe('77')
    expect(seen.slice(-2)).toEqual(['DELETE /api/v1/memory-snapshots/7', 'POST /api/v1/boxes/42/clone'])
  })

  it('counts the time the server already waited against readyTimeoutMs', async () => {
    vi.useFakeTimers()
    const booting = { id: 83, status: 'provisioning', provision_state: 'pending' }
    let polls = 0
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === 'GET') polls++
      const body = init.method === 'POST' ? { boxes: [box({ ...booting, wait: { outcome: 'timeout', ready: false, waited_ms: 20_000 } })] } : box(booting)
      return new Response(JSON.stringify(body), { status: 200 })
    }))
    const made = uno({ apiKey: 'k', baseUrl: api, readyTimeoutMs: 20_000 }).instances.create({ snapshotId: 'mem-7' })
    const failed = expect(made).rejects.toThrow(/not ready/)
    await vi.advanceTimersByTimeAsync(1_000)
    await failed
    expect(polls).toBe(1)
  })

  it('never copies the source instead when the snapshot cannot be started', async () => {
    const calls = mockFetch([() => [409, { error: 'NODE_FULL' }]], on)
    await expect(uno({ apiKey: 'k', baseUrl: api }).instances.create({ snapshotId: 'mem-7' })).rejects.toThrow(/NODE_FULL/)
    expect(calls).toHaveLength(1)
  })

  it('adopts a started machine whose answer was lost, and deletes one that failed to start', async () => {
    const calls = mockFetch(
      [
        () => {
          throw new TypeError('fetch failed')
        },
        () => [200, { boxes: [box({ id: 80, name: calls[0].body.name, created_at: new Date().toISOString() })] }],
        () => [201, { boxes: [box({ id: 81, status: 'error', provision_state: 'failed' })] }],
        () => [200, { status: 'deleted' }],
      ],
      on,
    )
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect((await compute.instances.create({ snapshotId: 'mem-7' })).instanceId).toBe('80')
    await expect(compute.instances.create({ snapshotId: 'mem-7' })).rejects.toThrow(/failed to start/)
    expect(calls[3]).toMatchObject({ method: 'DELETE', url: `${api}/api/v1/boxes/81?purge=now` })
  })

  it('after an abort deletes the machine it asked for, never a namesake', async () => {
    vi.useFakeTimers()
    const ctl = new AbortController()
    const now = () => new Date().toISOString()
    const calls = mockFetch(
      [
        () => {
          ctl.abort()
          throw new DOMException('aborted', 'AbortError')
        },
        () => [200, { boxes: [box({ id: 999, name: 'worker', created_at: now() })] }],
        () => [200, { boxes: [box({ id: 999, name: 'worker', created_at: now() }), box({ id: 82, name: calls[0].body.name, created_at: now() })] }],
        () => [200, { status: 'deleted' }],
      ],
      on,
    )
    const made = uno({ apiKey: 'k', baseUrl: api }).instances.create({ snapshotId: 'mem-7', name: 'worker', signal: ctl.signal })
    const failed = expect(made).rejects.toThrow(/abort/i)
    await vi.advanceTimersByTimeAsync(5_000)
    await failed
    expect(paths(calls).slice(1)).toEqual(['GET /api/v1/boxes', 'GET /api/v1/boxes', 'DELETE /api/v1/boxes/82?purge=now'])
  })

  it('lists disk snapshots when the memory list fails, unless the account is known to have one', async () => {
    const boxes = [box({ id: 2, name: 'computesdk-snapshot-42-0123456789ab', status: 'stopped' })]
    let memory: Reply = [503, 'upstream']
    let asked = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.endsWith('/boxes')) return new Response(JSON.stringify({ boxes }), { status: 200 })
      asked++
      return new Response(typeof memory[1] === 'string' ? memory[1] : JSON.stringify(memory[1]), { status: memory[0] })
    }))
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect((await compute.snapshot!.list()).map(s => s.id)).toEqual(['2'])
    memory = [200, { snapshots: [memsnap()] }]
    expect((await compute.snapshot!.list()).map(s => s.id)).toEqual(['mem-7', '2'])
    memory = [503, 'upstream']
    await expect(compute.snapshot!.list()).rejects.toThrow(/503/)
    // An account without the feature is asked once.
    asked = 0
    memory = [404, '404 page not found']
    const other = uno({ apiKey: 'k', baseUrl: api })
    await other.snapshot!.list()
    await other.snapshot!.list()
    expect(asked).toBe(1)
  })

  it('lists both kinds and deletes each through its own endpoint', async () => {
    const boxes = [
      box({ id: 2, name: 'computesdk-snapshot-42-0123456789ab', status: 'stopped' }),
      box({ id: 3, name: 'computesdk-snapshot-42-0123456789ac', status: 'stopped', created_at: '2026-12-23T00:00:01Z' }),
    ]
    const snapshots = [memsnap(), memsnap({ id: 8, source_box_id: 43 }), memsnap({ id: 9, state: 'failed' })]
    const calls = mockFetch(
      [
        c => [200, c.url.endsWith('/boxes') ? { boxes } : { snapshots }],
        c => [200, c.url.endsWith('/boxes') ? { boxes } : { snapshots }],
        () => [204, undefined],
        () => [404, { error: 'NOT_FOUND' }],
      ],
      on,
    )
    const compute = uno({ apiKey: 'k', baseUrl: api })
    expect((await compute.snapshot!.list({ instanceId: '42' })).map(s => s.id)).toEqual(['3', 'mem-7', '2'])
    await compute.snapshot!.delete('mem-7')
    await compute.snapshot!.delete('mem-7')
    expect(paths(calls.slice(2))).toEqual(['DELETE /api/v1/memory-snapshots/7', 'DELETE /api/v1/memory-snapshots/7'])
  })
})

describe('native file API', () => {
  const bytes = (s: string) => new TextEncoder().encode(s)

  it('reads and writes a file in one request each', async () => {
    const calls = mockFetch([
      () => [201, box()],
      () => [200, { path: 'a/b.txt', size: 5 }],
      () => [200, bytes('héllo'), { 'content-type': 'application/octet-stream', 'x-uno-file-size': '6' }],
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await sandbox.filesystem.writeFile('a/b.txt', 'hello')
    expect(calls[1]).toMatchObject({ method: 'PUT', url: `${api}/api/v1/boxes/42/files?path=a%2Fb.txt` })
    expect(Buffer.from(calls[1].raw!).toString()).toBe('hello')
    expect(await sandbox.filesystem.readFile('a/b.txt')).toBe('héllo')
    expect(calls).toHaveLength(3)
  })

  it('says "no such file" for a missing file', async () => {
    mockFetch([() => [201, box()], () => [404, { error: 'FILE_NOT_FOUND' }]])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await expect(sandbox.filesystem.readFile('/nope')).rejects.toThrow(/Cannot read \/nope: no such file/)
  })

  it('falls back to commands on a server without the endpoints, and stops asking it', async () => {
    const calls = mockFetch([
      () => [201, box()],
      () => [404, '404 page not found\n'],
      () => ok('5\naGVsbG8='),
      () => ok('2\naGk='),
      () => ok(),
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    expect(await sandbox.filesystem.readFile('/x')).toBe('hello')
    expect(await sandbox.filesystem.readFile('/y')).toBe('hi')
    await sandbox.filesystem.writeFile('/z', 'ok')
    // One probe of /files, then each operation is a single command.
    expect(calls.map(c => c.url.replace(api, '').split('?')[0])).toEqual([
      '/api/v1/boxes',
      '/api/v1/boxes/42/files',
      '/api/v1/boxes/42/run',
      '/api/v1/boxes/42/run',
      '/api/v1/boxes/42/run',
    ])
    expect(calls[4].body.cmd).toMatch(/^mkdir -p .* base64 -d > ".*\.tmp" && mv -f ".*\.tmp" "\/z"$/)
  })

  it('uses commands on a machine that cannot use the file API (501), and the API on other machines', async () => {
    const calls = mockFetch([
      () => [201, box()],
      () => [501, { error: 'FILES_API_UNAVAILABLE' }],
      () => ok('2\naGk='),
      () => ok('2\nb2s='),
      () => [201, box({ id: 43 })],
      () => [200, bytes('ok'), { 'content-type': 'application/octet-stream' }],
    ])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    const sandbox = await compute.instances.create()
    expect(await sandbox.filesystem.readFile('/y')).toBe('hi')
    // Asked once per machine: the second read goes straight to commands.
    expect(await sandbox.filesystem.readFile('/z')).toBe('ok')
    expect(calls[3].url).toMatch(/\/boxes\/42\/run$/)
    const other = await compute.instances.create()
    expect(await other.filesystem.readFile('/z')).toBe('ok')
    expect(calls[5].url).toContain('/boxes/43/files?path=%2Fz')
  })

  it('waits out FILES_BUSY (too many transfers on one machine)', async () => {
    mockFetch([
      () => [201, box()],
      () => [503, { error: 'FILES_BUSY' }],
      () => [200, { size: 2 }],
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await expect(sandbox.filesystem.writeFile('/a', 'hi')).resolves.toBeUndefined()
  })

  it('never takes the web app answering an unknown path for file bytes', async () => {
    mockFetch([
      () => [201, box()],
      () => [200, '<!doctype html><title>Uno</title>', { 'content-type': 'text/html' }],
      () => ok('2\naGk='),
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    expect(await sandbox.filesystem.readFile('/y')).toBe('hi')
  })

  it('never renames a short file into place when the file API goes away mid-file', async () => {
    const calls = mockFetch([
      () => [201, box()],
      () => [404, { error: 'DIRECT_NOT_AVAILABLE' }],
      c => [200, { size: c.raw!.length }],
      () => [200, '<!doctype html><title>Uno</title>', { 'content-type': 'text/html' }],
      () => ok(),
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    await expect(sandbox.filesystem.writeFile('/data/big.bin', 'x'.repeat(64 * 1024 * 1024 + 10))).rejects.toThrow(/stopped answering/)
    expect(calls[4].body.cmd).toMatch(/^rm -f ".*\.part"$/)
    expect(calls).toHaveLength(5)
  })

  it('gives up on a file read that gets no answer in minutes, not after 15 min per try', async () => {
    vi.useFakeTimers()
    let tries = 0
    vi.stubGlobal('fetch', vi.fn((_url: string, init: RequestInit) => {
      tries++
      return new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    }))
    const c = new UnoClient({ apiKey: 'k', baseUrl: api })
    const read = c.readFileNative(42, '/big').catch(e => e)
    await vi.advanceTimersByTimeAsync(12 * 60_000)
    const err = await read
    expect(err).toMatchObject({ name: 'TimeoutError' })
    expect(tries).toBe(5)
  })

  it('sends a file over the edge body limit as parts and renames it into place', async () => {
    const calls = mockFetch([
      () => [201, box()],
      () => [404, { error: 'DIRECT_NOT_AVAILABLE' }],
      c => [200, { size: c.raw!.length }],
      c => [200, { size: c.raw!.length }],
      () => ok(),
    ])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    const content = 'x'.repeat(64 * 1024 * 1024 + 10)
    await sandbox.filesystem.writeFile('/data/big.bin', content)
    expect(calls[2].url).toMatch(/files\?path=%2Fdata%2Fbig\.bin\.computesdk-[0-9a-f]{8}\.part$/)
    expect(calls[3].url).toMatch(/\.part&append=1$/)
    expect(calls[2].raw!.length + calls[3].raw!.length).toBe(content.length)
    expect(calls[4].body.cmd).toMatch(/^mv -f ".*\.part" "\/data\/big\.bin"$/)
  })
})

describe('commands on one machine', () => {
  it('queues concurrent commands instead of bouncing them off BOX_BUSY', async () => {
    let release!: () => void
    const gate = new Promise<void>(r => (release = r))
    const calls = mockFetch([() => [201, box()], async () => (await gate, ok('a')), () => ok('b')])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    const a = sandbox.runCommand('sleep 1; echo a')
    const b = sandbox.runCommand('echo b')
    await new Promise(r => setTimeout(r, 20))
    // The second command has not been sent while the first is running.
    expect(calls).toHaveLength(2)
    release()
    expect((await a).stdout).toBe('a')
    expect((await b).stdout).toBe('b')
    expect(calls).toHaveLength(3)
  })

  it('keeps commands on different machines parallel', async () => {
    const c = new UnoClient({ apiKey: 'k', baseUrl: api })
    let inFlight = 0
    let peak = 0
    mockFetch([1, 2].map(() => async () => {
      inFlight++
      peak = Math.max(peak, inFlight)
      await new Promise(r => setTimeout(r, 20))
      inFlight--
      return ok()
    }))
    await Promise.all([c.run(1, { cmd: 'true', timeout_s: 5 }), c.run(2, { cmd: 'true', timeout_s: 5 })])
    expect(peak).toBe(2)
  })

  it('lists a directory in one command', async () => {
    const calls = mockFetch([() => [201, box()], () => ok('f\t5\t1700000000.5\ta.txt\nd\t4096\t1700000000\tsub\n')])
    const sandbox = await uno({ apiKey: 'k', baseUrl: api }).instances.create()
    const entries = await sandbox.filesystem.readdir('/data')
    expect(entries.map(e => [e.name, e.type, e.size])).toEqual([
      ['a.txt', 'file', 5],
      ['sub', 'directory', 4096],
    ])
    expect(calls).toHaveLength(2)
  })
})

describe('boot from a Docker image', () => {
  it('sends an image reference as image, a bare slug as template', async () => {
    const calls = mockFetch([() => [201, box()], () => [201, box()], () => [201, box()], () => [201, box()]])
    const compute = uno({ apiKey: 'k', baseUrl: api })
    await compute.instances.create({ image: 'ubuntu:24.04' } as any)
    await compute.instances.create({ image: 'ghcr.io/owner/app@sha256:' + 'a'.repeat(64) } as any)
    await compute.instances.create({ image: 'debian-12' } as any)
    await compute.instances.create({ templateId: 'ubuntu-22.04', image: 'ubuntu:24.04' } as any)
    expect(calls.map(c => [c.body.image, c.body.template])).toEqual([
      ['ubuntu:24.04', undefined],
      ['ghcr.io/owner/app@sha256:' + 'a'.repeat(64), undefined],
      [undefined, 'debian-12'],
      [undefined, 'ubuntu-22.04'],
    ])
  })
})
