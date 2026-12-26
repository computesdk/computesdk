import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'

class Session extends EventEmitter {
  alpnProtocol = 'h2'
  ref = vi.fn()
  unref = vi.fn()
  destroy = vi.fn()
  ping = vi.fn((answered: (error: Error | null) => void) => answered(null))
  /** The host the API's health response names. */
  static hint: string | undefined
  status = 201
  record: Record<string, unknown> = { id: 'created', runtime: 'node20' }
  health = vi.fn(() => {
    const stream = Object.assign(new EventEmitter(), { resume() {} })
    this.once('connect', () => {
      stream.emit('response', { ':status': 200, link: Session.hint && `<${Session.hint}>; rel="preconnect"` })
    })
    return stream
  })
  request(headers: Record<string, unknown>, options?: { endStream?: boolean }) {
    return headers[':path'] === '/api/health' ? this.health() : this.api(headers, options)
  }
  api = vi.fn((_headers?: Record<string, unknown>, options?: { endStream?: boolean }) => {
    const stream = new EventEmitter()
    const respond = () => {
      queueMicrotask(() => {
        stream.emit('response', { ':status': this.status })
        stream.emit('data', JSON.stringify(this.record))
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
  Session.hint = undefined
  const connect = vi.fn((_origin: string, _options: Record<string, unknown>) => new Session())
  const mockH2 = { connect, constants: { NGHTTP2_REFUSED_STREAM: 7 } }
  const workers: Worker[] = []
  class Worker extends EventEmitter {
    constructor(_file: URL, private options: { workerData: { ready: Int32Array; index: number } }) {
      super()
      workers.push(this)
    }
    connected() { this.options.workerData.ready[this.options.workerData.index] = 1 }
    reply(id: number, body: unknown, extra = {}) {
      return [id, { status: 200, ok: true, text: JSON.stringify(body), ...extra }]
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
    expect(session.api).not.toHaveBeenCalled()
  }
  second.emit('remoteSettings', { maxConcurrentStreams: 10 })
  await provider.instances.create()
  expect(first.api).not.toHaveBeenCalled()
  expect(second.api).toHaveBeenCalledTimes(1)
  first.emit('remoteSettings', {})
  await Promise.all([provider.instances.create(), provider.instances.create()])
  expect(first.api).toHaveBeenCalledTimes(1)
  expect(second.api).toHaveBeenCalledTimes(2)
  expect(connect).toHaveBeenCalledTimes(2)
})

it.each([undefined, 1])('only retries a cancelled create before stream assignment (id=%s)', async id => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.api.mockImplementationOnce(() => {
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
    expect(second.api).toHaveBeenCalledOnce()
  } else {
    await expect(provider.instances.create()).rejects.toThrow(/cancelled/)
    expect(second.api).not.toHaveBeenCalled()
  }
  expect(first.api).toHaveBeenCalledOnce()
})

it('shares workers only with opted-in clients and releases them when idle', async () => {
  vi.useFakeTimers()
  const { connect, workers, kedge, provider } = await load({ KEDGE_API_URL: 'https://127.0.0.1/api' }, { ioThreads: 2 })
  const { api } = connect.mock.results[0].value as Session
  kedge({ ioThreads: 2 })
  expect(workers).toHaveLength(2)
  const worker = workers[0]
  worker.connected()
  const create = provider.instances.create()
  expect(api).not.toHaveBeenCalled()
  await kedge({}).instances.create()
  expect(api).toHaveBeenCalledOnce()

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
  for (const { value } of connect.mock.results) expect(value.api).not.toHaveBeenCalled()
})

it('starts two workers by default where there are CPUs for them, and sends itself until one connects', async () => {
  vi.useFakeTimers()
  const url = { KEDGE_API_URL: 'https://127.0.0.1/api', KEDGE_IO_THREADS: '' }
  expect((await load(url, {}, 3)).workers).toHaveLength(0)

  const { connect, workers, provider } = await load(url, {})
  expect(workers.map(w => w.keepsProcessAlive)).toEqual([false, false])
  expect((await provider.instances.create()).instanceId).toBe('created')
  const sent = () => connect.mock.results.reduce((n, { value }) => n + value.api.mock.calls.length, 0)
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
  expect(session.api).toHaveBeenCalledOnce()
  vi.advanceTimersByTime(29_999)
  expect(session.destroy).not.toHaveBeenCalled()
  vi.advanceTimersByTime(1)
  expect(session.destroy).toHaveBeenCalledOnce()
})

it('gives up on a host that stops answering pings, but not on a slow command', async () => {
  vi.useFakeTimers()
  const { connect, provider } = await load()
  const session = connect.mock.results[0].value as Session
  session.emit('remoteSettings', {})
  const stream = Object.assign(new EventEmitter(), { end() {} })
  session.api.mockReturnValue(stream)
  session.destroy.mockImplementation(error => stream.emit('error', error))
  const create = provider.instances.create()
  vi.advanceTimersByTime(600_000)
  expect(session.destroy).not.toHaveBeenCalled()
  session.ping.mockImplementation(() => {})
  vi.advanceTimersByTime(20_000)
  // New requests are no sign of life.
  const late = provider.instances.create()
  vi.advanceTimersByTime(10_000)
  await expect(create).rejects.toThrow('stopped responding')
  await expect(late).rejects.toThrow('stopped responding')
  expect(session.api).toHaveBeenCalledTimes(2)
  expect(connect).toHaveBeenCalledTimes(2)
  await provider.instances.create()
  expect(connect).toHaveBeenCalledTimes(3)
})

it('does not replay a failed create when a different handshake falls back to HTTP/1', async () => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.emit('remoteSettings', {})
  const create = provider.instances.create()
  const stream = first.api.mock.results[0].value
  second.alpnProtocol = 'http/1.1'
  second.emit('connect')
  expect(second.destroy).toHaveBeenCalledOnce()
  stream.emit('error', new Error('lost reply'))
  await expect(create).rejects.toThrow('lost reply')
  expect(first.api).toHaveBeenCalledOnce()
})

it('does not replay a create after an ambiguous session cancellation', async () => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.emit('remoteSettings', {})
  second.emit('remoteSettings', {})
  const create = provider.instances.create()
  const error = Object.assign(new Error('lost reply'), { code: 'ERR_HTTP2_SESSION_CANCEL' })
  first.api.mock.results[0].value.emit('error', error)
  await expect(create).rejects.toThrow('lost reply')
  expect(second.api).not.toHaveBeenCalled()
})

it('retries an explicit stream refusal on another session', async () => {
  const { connect, provider } = await load()
  const [first, second] = connect.mock.results.map(r => r.value as Session)
  first.emit('remoteSettings', {})
  second.emit('remoteSettings', {})
  const create = provider.instances.create()
  const stream = first.api.mock.results[0].value
  stream.rstCode = 7
  stream.emit('error', new Error('refused'))
  await create
  expect(first.api).toHaveBeenCalledOnce()
  expect(second.api).toHaveBeenCalledOnce()
})

it('rejects partial responses after stream cancellation', async () => {
  const { connect, provider } = await load()
  const first = connect.mock.results[0].value as Session
  first.emit('remoteSettings', {})
  const create = provider.instances.create()
  first.api.mock.results[0].value.rstCode = 8
  await expect(create).rejects.toThrow('interrupted')
  expect(first.api).toHaveBeenCalledOnce()
})

const DIRECT = 'https://host1.example.invalid/secret'

function sessionsFor(connect: Awaited<ReturnType<typeof load>>['connect'], origin: string) {
  return connect.mock.results.filter((_, i) => connect.mock.calls[i][0] === origin).map(r => r.value as Session)
}

it('connects to the host the API names before the first create, then sends sandbox requests there', async () => {
  const { connect, provider } = await load()
  Session.hint = 'https://host1.example.invalid'
  const [api, spare] = sessionsFor(connect, 'https://example.invalid')
  expect(api.health.mock.calls.length + spare.health.mock.calls.length).toBe(1)
  api.record = { ...api.record, direct_url: DIRECT }
  api.emit('connect')
  const direct = sessionsFor(connect, 'https://host1.example.invalid')
  expect(direct).toHaveLength(2)
  for (const session of direct) expect(session.unref).toHaveBeenCalled()
  direct[1].emit('connect')

  const sandbox = await provider.instances.create()
  direct[1].record = { stdout: 'hi', exit_code: 0 }
  expect((await sandbox.runCommand('echo hi')).stdout).toBe('hi')
  await sandbox.destroy()
  expect(connect).toHaveBeenCalledTimes(4)
  expect(api.api).toHaveBeenCalledOnce()
  const sent = direct[1].api.mock.calls.map(([headers]) => headers)
  expect(sent).toEqual([
    expect.objectContaining({ ':method': 'POST', ':path': '/secret/exec' }),
    expect.objectContaining({ ':method': 'DELETE', ':path': '/secret' }),
  ])
  for (const headers of sent) expect(headers).not.toHaveProperty('authorization')
})

it('answers through the API while the connection to the sandbox host opens', async () => {
  const { connect, provider } = await load()
  const [api] = sessionsFor(connect, 'https://example.invalid')
  api.emit('connect')
  api.record = { ...api.record, direct_url: DIRECT, exit_code: 0 }
  const sandbox = await provider.instances.create()
  await sandbox.runCommand('true')
  const direct = sessionsFor(connect, 'https://host1.example.invalid')
  expect(direct).toHaveLength(2)
  expect(api.api).toHaveBeenLastCalledWith(
    expect.objectContaining({ ':path': '/api/sandboxes/created/exec', authorization: 'Bearer key' }), undefined
  )
  direct[0].emit('connect')
  await sandbox.runCommand('true')
  expect(direct[0].api).toHaveBeenCalledOnce()
  expect(connect).toHaveBeenCalledTimes(4)
})

it.each(['refuses the URL', 'drops the connection'])('reads through the API when the sandbox host %s', async problem => {
  const { connect, provider } = await load()
  const [api] = sessionsFor(connect, 'https://example.invalid')
  api.emit('connect')
  api.record = { ...api.record, direct_url: DIRECT }
  const sandbox = await provider.instances.create()
  await sandbox.getInfo()
  const [direct] = sessionsFor(connect, 'https://host1.example.invalid')
  direct.emit('connect')
  if (problem === 'refuses the URL') direct.status = 401
  else {
    direct.api.mockImplementation(() => {
      const stream = Object.assign(new EventEmitter(), { end() {} })
      queueMicrotask(() => stream.emit('error', Object.assign(new Error('reset'), { code: 'ECONNRESET' })))
      return stream
    })
    await expect(sandbox.runCommand('true')).rejects.toThrow('to sandbox created failed: reset')
    direct.api.mockClear()
  }
  api.api.mockClear()
  api.record = { id: 'created', runtime: 'node20', status: 'running' }
  await sandbox.getInfo()
  await sandbox.getInfo()
  expect(direct.api).toHaveBeenCalledOnce()
  expect(api.api).toHaveBeenCalledTimes(2)
  expect(api.api).toHaveBeenCalledWith(
    expect.objectContaining({ ':path': '/api/sandboxes/created', authorization: 'Bearer key' }), { endStream: true }
  )
})

it.each(['is full', 'refuses the request'])('sends a command through the API when the sandbox host %s', async problem => {
  const { connect, provider } = await load()
  const [api] = sessionsFor(connect, 'https://example.invalid')
  api.emit('connect')
  api.record = { ...api.record, direct_url: DIRECT, exit_code: 0 }
  const sandbox = await provider.instances.create()
  await sandbox.runCommand('true')
  const direct = sessionsFor(connect, 'https://host1.example.invalid')
  const held = Object.assign(new EventEmitter(), { rstCode: 7, end() {} })
  for (const session of direct) {
    session.emit('remoteSettings', { maxConcurrentStreams: 1 })
    session.api.mockReturnValue(held)
  }
  api.api.mockClear()
  const commands = [sandbox.runCommand('true')]
  if (problem === 'is full') {
    commands.push(sandbox.runCommand('true'), sandbox.runCommand('true'))
    await commands[2]
    expect(api.api).toHaveBeenCalledOnce()
  }
  held.emit('error', new Error('refused'))
  for (const result of await Promise.all(commands)) expect(result.exitCode).toBe(0)
  expect(api.api).toHaveBeenCalledTimes(commands.length)
  expect(connect).toHaveBeenCalledTimes(4)
})

it('passes the sandbox URL to the workers until its host refuses it', async () => {
  const { connect, workers: [worker], provider } = await load({ KEDGE_API_URL: 'https://127.0.0.1/api' }, { ioThreads: 2 })
  worker.connected()
  const create = provider.instances.create()
  await new Promise(setImmediate)
  worker.emit('message', [worker.reply(1, { id: 'w', runtime: 'node20', direct_url: DIRECT })])
  const sandbox = await create

  // Runs two commands at once and returns the message that carried them.
  const run = async (...ids: number[]) => {
    const done = Promise.all(ids.map(() => sandbox.runCommand('true')))
    await new Promise(setImmediate)
    worker.emit('message', ids.map(id => worker.reply(id, { exit_code: 0 }, { stale: id === 3 })))
    await done
    return worker.postMessage.mock.lastCall![0]
  }
  expect(await run(2, 3)).toEqual([2, 3].map(id => [id, ...Array(4).fill(expect.anything()), `${DIRECT}/exec`]))
  expect((await run(4))[0].at(-1)).toBeUndefined()
  for (const { value } of connect.mock.results) expect(value.api).not.toHaveBeenCalled()
})
