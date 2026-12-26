import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'

class Session extends EventEmitter {
  alpnProtocol = 'h2'
  ref = vi.fn()
  unref = vi.fn()
  destroy = vi.fn()
  request = vi.fn((_headers?: Record<string, unknown>, options?: { endStream?: boolean }) => {
    const stream = new EventEmitter()
    const respond = () => {
      queueMicrotask(() => {
        stream.emit('response', { ':status': 201 })
        stream.emit('data', JSON.stringify({ id: 'created', runtime: 'node20' }))
        stream.emit('end')
      })
    }
    if (options?.endStream) respond()
    return Object.assign(stream, {
      end() {
        respond()
      },
    })
  })
}

async function load(
  env: Record<string, string | undefined> = {},
  config: Record<string, unknown> = { preconnect: true },
  cpus = 4
) {
  vi.resetModules()
  const connect = vi.fn((_origin: string, _options: Record<string, unknown>) => new Session())
  const mockH2 = { connect, constants: { NGHTTP2_REFUSED_STREAM: 7 } }
  const workers: Worker[] = []
  class Worker extends EventEmitter {
    constructor(_file: URL, private options: { workerData: { ready: Int32Array; index: number } }) {
      super()
      workers.push(this)
    }
    connected() { this.options.workerData.ready[this.options.workerData.index] = 1 }
    reply(id: number, body: unknown) {
      return [id, { status: 200, ok: true, text: JSON.stringify(body) }]
    }
    keepsProcessAlive = true
    ref() { this.keepsProcessAlive = true }
    unref() { this.keepsProcessAlive = false }
    // As in Node, listening for messages undoes an earlier unref.
    on(event: string, listener: (...args: unknown[]) => void) {
      if (event === 'message') this.ref()
      return super.on(event, listener)
    }
    postMessage = vi.fn()
    terminate = vi.fn()
  }
  const origBuiltin = process.getBuiltinModule
  const getBuiltinModule = (id: string) =>
    id === 'node:http2'
      ? mockH2
      : id === 'node:worker_threads'
        ? { isMainThread: true, Worker }
        : id === 'node:os'
          ? { availableParallelism: () => cpus }
          : origBuiltin?.(id)
  vi.stubGlobal('process', Object.create(process, { getBuiltinModule: { value: getBuiltinModule } }))
  for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
    vi.stubEnv(key, '')
    vi.stubEnv(key.toLowerCase(), '')
  }
  const defaults = {
    KEDGE_IO_THREADS: '0',
    KEDGE_API_URL: 'https://example.invalid/api',
    KEDGE_API_KEY: 'key',
    KEDGE_TOKEN: '',
    KEDGE_DISABLE_H2: '',
    KEDGE_PRECONNECT: '',
  }
  for (const [key, value] of Object.entries({ ...defaults, ...env })) vi.stubEnv(key, value)
  const { kedge } = await import('../index')
  return { connect, workers, kedge, provider: kedge(config) }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it.each([
  [{ KEDGE_PRECONNECT: '0' }, {}],
  [{ KEDGE_PRECONNECT: 'false' }, {}],
  [{ KEDGE_API_KEY: '' }, {}],
  [{ KEDGE_API_KEY: '' }, { apiKey: 'key', preconnect: false }],
])('connects to nothing ahead of time with %j and %j', async (env, config) => {
  const { connect, workers } = await load({ KEDGE_IO_THREADS: '', ...env }, config)
  expect(connect).not.toHaveBeenCalled()
  expect(workers).toHaveLength(0)
})

it('connects on import even if the client opts out, and skips pending handshakes', async () => {
  const { connect, provider } = await load({}, { preconnect: false })
  expect(connect).toHaveBeenCalledTimes(2)
  expect(connect).toHaveBeenCalledWith('https://example.invalid', expect.any(Object))
  const sessions = connect.mock.results.map(r => r.value as Session)
  const [first, second] = sessions
  for (const session of sessions) {
    expect(session.unref).toHaveBeenCalled()
    expect(session.request).not.toHaveBeenCalled()
  }
  second.emit('remoteSettings', { maxConcurrentStreams: 10 })
  await provider.instances.create()
  expect(first.request).not.toHaveBeenCalled()
  expect(second.request).toHaveBeenCalledTimes(1)
  first.emit('remoteSettings', {})
  await Promise.all([provider.instances.create(), provider.instances.create()])
  expect(first.request).toHaveBeenCalledTimes(1)
  expect(second.request).toHaveBeenCalledTimes(2)
  expect(connect).toHaveBeenCalledTimes(2)
})

it.each([undefined, 1])('only retries a cancelled create before stream assignment (id=%s)', async id => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.request.mockImplementationOnce(() => {
    const stream = new EventEmitter()
    return Object.assign(stream, {
      id,
      end() {
        stream.emit('error', Object.assign(new Error('cancelled'), { code: 'ERR_HTTP2_STREAM_CANCEL' }))
      },
    })
  })
  if (id === undefined) {
    expect((await provider.instances.create()).instanceId).toBe('created')
    expect(second.request).toHaveBeenCalledOnce()
  } else {
    await expect(provider.instances.create()).rejects.toThrow(/cancelled/)
    expect(second.request).not.toHaveBeenCalled()
  }
  expect(first.request).toHaveBeenCalledOnce()
})

it('shares workers only with opted-in clients and releases them when idle', async () => {
  vi.useFakeTimers()
  const { connect, workers, kedge, provider } = await load({ KEDGE_API_URL: 'https://127.0.0.1/api' }, { ioThreads: 2 })
  const { request } = connect.mock.results[0].value as Session
  kedge({ ioThreads: 2 })
  expect(workers).toHaveLength(2)
  const worker = workers[0]
  worker.connected()
  const create = provider.instances.create()
  expect(request).not.toHaveBeenCalled()
  await kedge({}).instances.create()
  expect(request).toHaveBeenCalledOnce()

  vi.advanceTimersByTime(30_000)
  expect(worker.terminate).not.toHaveBeenCalled()
  worker.emit('message', [worker.reply(1, { id: 'worker-vm' })])
  expect((await create).instanceId).toBe('worker-vm')
  vi.advanceTimersByTime(30_000)
  for (const w of workers) expect(w.terminate).toHaveBeenCalledOnce()
})

it('rejects pending creates on worker failure without replaying them', async () => {
  const { connect, workers, provider } = await load({ KEDGE_API_URL: 'https://127.0.0.1/api' }, { ioThreads: 2 })
  workers[0].connected()
  const create = provider.instances.create()
  workers[0].emit('error', new Error('worker disconnected'))
  await expect(create).rejects.toThrow('worker disconnected')
  for (const { value } of connect.mock.results) expect(value.request).not.toHaveBeenCalled()
})

it('starts two workers by default where there are CPUs for them, and sends itself until one connects', async () => {
  vi.useFakeTimers()
  const url = { KEDGE_API_URL: 'https://127.0.0.1/api', KEDGE_IO_THREADS: '' }
  expect((await load(url, {}, 3)).workers).toHaveLength(0)

  const { connect, workers, provider } = await load(url, {})
  expect(workers.map(w => w.keepsProcessAlive)).toEqual([false, false])
  expect((await provider.instances.create()).instanceId).toBe('created')
  const sent = () => connect.mock.results.reduce((n, { value }) => n + value.request.mock.calls.length, 0)
  expect(sent()).toBe(1)

  workers[1].connected()
  const create = provider.instances.create()
  expect(workers[1].keepsProcessAlive).toBe(true)
  workers[1].emit('message', [workers[1].reply(1, { id: 'worker-vm' })])
  expect((await create).instanceId).toBe('worker-vm')
  expect(workers[1].keepsProcessAlive).toBe(false)

  // A bundled app may not ship the worker file.
  for (const worker of workers) { worker.emit('error', new Error('Cannot find module')); worker.emit('exit') }
  vi.advanceTimersByTime(30_000)
  await provider.instances.create()
  expect(sent()).toBe(2)
  expect(workers).toHaveLength(2)
})

it.each([
  { env: { KEDGE_API_KEY: '' }, config: { apiKey: 'key', http2: false, preconnect: true } },
  { env: { HTTPS_PROXY: 'http://proxy.invalid', KEDGE_PRECONNECT: '1' }, config: { ioThreads: 2 } },
])('uses fetch without direct connections for %j', async ({ env, config }) => {
  const fetchSpy = vi.fn(async () => ({
    ok: true,
    status: 201,
    statusText: 'Created',
    text: async () => JSON.stringify({ id: 'via-fetch', runtime: 'node20', status: 'running', created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-01T00:05:00Z' }),
  }))
  vi.stubGlobal('fetch', fetchSpy)
  const { connect, workers, provider } = await load(env, config)
  const sb = await provider.instances.create()
  expect(sb.instanceId).toBe('via-fetch')
  expect(fetchSpy).toHaveBeenCalledOnce()
  expect(connect).not.toHaveBeenCalled()
  expect(workers).toHaveLength(0)
})

it('replaces failed preconnections and only expires idle sessions', async () => {
  vi.useFakeTimers()
  const { connect, provider } = await load()
  for (const { value } of connect.mock.results) value.emit('error', new Error('offline'))
  const create = provider.instances.create()
  expect(connect).toHaveBeenCalledTimes(3)
  const session = connect.mock.results[2].value as Session
  vi.advanceTimersByTime(30_000)
  expect(session.destroy).not.toHaveBeenCalled()
  await create
  expect(session.request).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(29_999)
  expect(session.destroy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(session.destroy).toHaveBeenCalledOnce()
})

it('does not replay a failed create when a different handshake falls back to HTTP/1', async () => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.emit('remoteSettings', {})
  const create = provider.instances.create()
  const stream = first.request.mock.results[0].value
  second.alpnProtocol = 'http/1.1'
  second.emit('connect')
  expect(second.destroy).toHaveBeenCalledOnce()
  stream.emit('error', new Error('lost reply'))
  await expect(create).rejects.toThrow('lost reply')
  expect(first.request).toHaveBeenCalledOnce()
})

it('does not replay a create after an ambiguous session cancellation', async () => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.emit('remoteSettings', {})
  second.emit('remoteSettings', {})
  const create = provider.instances.create()
  const error = Object.assign(new Error('lost reply'), { code: 'ERR_HTTP2_SESSION_CANCEL' })
  first.request.mock.results[0].value.emit('error', error)
  await expect(create).rejects.toThrow('lost reply')
  expect(second.request).not.toHaveBeenCalled()
})

it('retries an explicit stream refusal on another session', async () => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.emit('remoteSettings', {})
  second.emit('remoteSettings', {})
  const create = provider.instances.create()
  const stream = first.request.mock.results[0].value
  stream.rstCode = 7
  stream.emit('error', new Error('refused'))
  await create
  expect(first.request).toHaveBeenCalledOnce()
  expect(second.request).toHaveBeenCalledOnce()
})

it('rejects partial responses after stream cancellation', async () => {
  const { connect, provider } = await load()
  const first = connect.mock.results[0].value as Session
  first.emit('remoteSettings', {})
  const create = provider.instances.create()
  first.request.mock.results[0].value.rstCode = 8
  await expect(create).rejects.toThrow('interrupted')
  expect(first.request).toHaveBeenCalledOnce()
})
