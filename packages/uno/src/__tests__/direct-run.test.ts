import { afterEach, describe, expect, it, vi } from 'vitest'
import { uno } from '../index'

const api = 'https://api.test'
const node = 'https://node.test'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const finished = (stdout: string) => json(200, { status: 'finished', exit_code: 0, stdout, stderr: '', command_started: true, via: 'direct' })
const dropped = (code = 'ECONNRESET', syscall = 'read') => Object.assign(new TypeError('fetch failed'), { cause: { code, syscall } })
const cut = (status: number) => new Response(new ReadableStream({ start: c => c.error(new TypeError('terminated')) }), { status })

interface Run {
  cmd: string
  run_key?: string
  epoch?: string
}

/** An API that sends the channel along with a created machine, and that machine's server. */
function world(o: { direct?: boolean; epoch?: string; health?: () => Response | Promise<Response>; onRun?: (r: Run, n: number) => Response | Promise<Response>; create?: () => Promise<void>; urls?: unknown; grantFails?: () => boolean } = {}) {
  const log: string[] = []
  const runs: Run[] = []
  let id = 0
  const ttl = { ms: 15 * 60_000 }
  const grant = () => ({ url: `${node}/direct/v1/run`, token: `t${id}`, expires_at: new Date(Date.now() + ttl.ms).toISOString(), node_id: 5 })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const u = new URL(url)
    log.push(`${init.method} ${u.host} ${u.pathname}`)
    const auth = new Headers(init.headers).get('authorization')
    if (u.origin === node) expect(auth ?? '').not.toContain('secret')
    if (u.pathname === '/api/v1/direct') return o.direct === false ? json(404, { error: 'DIRECT_NOT_AVAILABLE' }) : json(200, { urls: 'urls' in o ? o.urls : [node] })
    if (u.pathname === '/api/v1/boxes') {
      expect(u.searchParams.get('direct')).toBe('true')
      // Only a person can say that a person agreed.
      expect(url).not.toContain('human_confirmed')
      await o.create?.()
      const box = { id: ++id, name: 'b', status: 'running', provision_state: 'ready', vcpu: 2, ram_mb: 2048, disk_gb: 10, created_at: '2026-12-25T00:00:00Z' }
      return json(201, o.direct === false ? box : { ...box, direct: grant() })
    }
    if (/^\/api\/v1\/boxes\/\d+\/direct$/.test(u.pathname)) return o.grantFails?.() ? json(500, {}) : json(200, grant())
    if (/^\/api\/v1\/boxes\/\d+\/run$/.test(u.pathname)) return json(200, { status: 'finished', exit_code: 0, stdout: 'api', stderr: '' })
    if (init.method === 'DELETE') return json(200, {})
    if (u.pathname === '/direct/v1/health') return o.health ? o.health() : json(200, { ok: true, node_id: 5, epoch: o.epoch ?? 'e1' })
    if (u.pathname === '/direct/v1/runs') {
      const r = JSON.parse(init.body as string) as Run
      runs.push(r)
      return o.onRun ? o.onRun(r, runs.length) : finished('direct')
    }
    throw new Error(`unexpected request ${init.method} ${url}`)
  })
  const count = (what: string) => log.filter(l => l.includes(what)).length
  return { log, runs, count, ttl, provider: uno({ apiKey: 'secret', baseUrl: api }) }
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20))

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('commands straight to the machine’s server', () => {
  it('uses the token that came with the machine once the server has answered', async () => {
    const w = world()
    const sandbox = await w.provider.instances.create()
    await settle()
    const r = await sandbox.runCommand('node -v')
    expect(r).toMatchObject({ stdout: 'direct', exitCode: 0 })
    expect(w.runs[0]).toMatchObject({ cmd: 'node -v', epoch: 'e1', timeout_s: 300, wait_s: 50 })
    expect(w.runs[0].run_key).toMatch(/^[A-Za-z0-9_-]{16,128}$/)
    // A single create asks for nothing extra, and no token is asked for separately.
    expect(w.count('/api/v1/direct')).toBe(0)
    expect(w.count('/direct') - w.count('/direct/v1')).toBe(0)
    expect(JSON.stringify(await sandbox.getInfo().catch(() => ({})))).not.toContain('t1')
  })

  it('opens connections while several machines are being created', async () => {
    let open = 0
    const w = world({ create: () => new Promise(resolve => setTimeout(resolve, 60 + 5 * open++)) })
    const all = await Promise.all(Array.from({ length: 5 }, () => w.provider.instances.create()))
    expect(w.count('GET api.test /api/v1/direct')).toBe(1)
    expect(w.count('/direct/v1/health')).toBe(5)
    // The server is known by now: the first command of every machine goes there at once.
    const out = await Promise.all(all.map(s => s.runCommand('node -v')))
    expect(out.every(r => r.stdout === 'direct')).toBe(true)
    // The next machine gets its connection without a question.
    await w.provider.instances.create()
    expect(w.count('GET api.test /api/v1/direct')).toBe(1)
    expect(w.count('/direct/v1/health')).toBe(6)
  })

  it('changes nothing for an account without the channel', async () => {
    const w = world({ direct: false })
    const all = await Promise.all([1, 2, 3].map(() => w.provider.instances.create()))
    await Promise.all([1, 2].map(() => w.provider.instances.create()))
    expect((await all[0].runCommand('id')).stdout).toBe('api')
    expect(w.count('GET api.test /api/v1/direct')).toBe(1)
    expect(w.count('node.test')).toBe(0)
  })

  it('goes through the API when the server cannot be reached or does not take keyed commands', async () => {
    for (const health of [() => Promise.reject(dropped('ECONNREFUSED', 'connect')), () => json(502, {}), () => json(200, { ok: true })]) {
      const w = world({ health })
      const sandbox = await w.provider.instances.create()
      await settle()
      expect((await sandbox.runCommand('id')).stdout).toBe('api')
      expect(w.runs).toHaveLength(0)
      vi.unstubAllGlobals()
    }
  })

  it('goes through the API when the command certainly did not start', async () => {
    const never: (() => Response | Promise<Response>)[] = [
      () => json(409, { error: 'NOT_RUNNING', command_started: false, retry_safe: true }),
      () => json(429, { error: 'RATE_LIMITED', command_started: false, retry_safe: true }),
      () => json(409, { error: 'AGENT_RESTARTED' }),
      () => new Response('<html>503</html>', { status: 503 }),
      () => json(500, { error: 'EXEC_FAILED', detail: 'exec channel [uno:guest=not-started]', command_started: false, retry_safe: true }),
      () => Promise.reject(dropped('ECONNREFUSED', 'connect')),
      () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ETIMEDOUT', errors: [{ syscall: 'connect' }, { syscall: 'connect' }] } })),
      () => new Response('<html>404</html>', { status: 404 }),
      () => json(403, { error: 'WRONG_NODE' }),
      () => json(413, { error: 'COMMAND_TOO_LARGE', command_started: false, retry_safe: true }),
    ]
    for (const onRun of never) {
      const w = world({ onRun })
      const sandbox = await w.provider.instances.create()
      await settle()
      expect((await sandbox.runCommand('id')).stdout).toBe('api')
      expect(w.runs).toHaveLength(1)
      vi.unstubAllGlobals()
    }
  })

  it('asks for the same run again after a broken connection, and never starts it through the API', async () => {
    const w = world({ onRun: (_, n) => (n < 3 ? Promise.reject(dropped()) : finished('once')) })
    const sandbox = await w.provider.instances.create()
    await settle()
    expect((await sandbox.runCommand('echo x >> f')).stdout).toBe('once')
    expect(new Set(w.runs.map(r => r.run_key)).size).toBe(1)
    expect(w.runs).toHaveLength(3)
    expect(w.count('/run')).toBe(3)
  })

  it('reports a lost command instead of running it twice', async () => {
    for (const second of [() => json(409, { error: 'AGENT_RESTARTED' }), () => json(410, { error: 'RUN_RESULT_GONE', command_started: true, retry_safe: false })]) {
      const w = world({ onRun: (_, n) => (n === 1 ? Promise.reject(dropped()) : second()) })
      const sandbox = await w.provider.instances.create()
      await settle()
      await expect(sandbox.runCommand('echo x >> f')).rejects.toThrow(/AGENT_RESTARTED|RUN_RESULT_GONE/)
      expect(w.count('api.test /api/v1/boxes/1/run')).toBe(0)
      vi.unstubAllGlobals()
    }
  })

  it('waits for a long command in turns, with a new token when the old one runs out', async () => {
    const w = world({
      onRun: (_, n) => (n === 2 ? json(401, { error: 'TOKEN_EXPIRED', command_started: false, retry_safe: true }) : n < 4 ? json(202, { status: 'running', command_started: true }) : finished('slow')),
    })
    const sandbox = await w.provider.instances.create()
    await settle()
    expect((await sandbox.runCommand('make')).stdout).toBe('slow')
    expect(w.runs).toHaveLength(4)
    expect(new Set(w.runs.map(r => r.run_key)).size).toBe(1)
    expect(w.count('POST api.test /api/v1/boxes/1/direct')).toBe(1)
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('passes on an error of a command that started', async () => {
    const w = world({ onRun: () => json(500, { error: 'EXEC_FAILED', detail: 'exec timed out [uno:guest=started]' }) })
    const sandbox = await w.provider.instances.create()
    await settle()
    await expect(sandbox.runCommand('sleep 999')).rejects.toThrow('EXEC_FAILED')
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('never calls a command safe to repeat once a request may have started it', async () => {
    const after: (() => Response)[] = [
      () => json(409, { error: 'NOT_RUNNING', command_started: false, retry_safe: true }),
      () => json(404, { error: 'NOT_FOUND', command_started: false, retry_safe: true }),
      () => json(500, { error: 'EXEC_FAILED', command_started: false, retry_safe: true }),
      () => new Response('<html>404</html>', { status: 404 }),
    ]
    for (const then of after) {
      const w = world({ onRun: (_, n) => (n === 1 ? Promise.reject(dropped()) : then()) })
      const sandbox = await w.provider.instances.create()
      await settle()
      const err = await sandbox.runCommand('echo x >> f').then(() => undefined, (e: unknown) => e as Error & { body?: Record<string, unknown> })
      expect(err?.message).toContain('may have started')
      expect(JSON.stringify(err)).not.toContain('"retry_safe":true')
      expect(JSON.stringify(err)).not.toContain('"command_started":false')
      expect(w.count('/boxes/1/run')).toBe(0)
      vi.unstubAllGlobals()
    }
  })

  it('asks again after any answer that does not say whether the command started', async () => {
    const unclear: (() => Response | Promise<Response>)[] = [
      () => new Response('<html>502</html>', { status: 502 }),
      () => new Response('<html>500</html>', { status: 500 }),
      () => cut(200),
      () => cut(500),
      () => cut(503),
      // The same code as a refused connect, but on a connection that was open.
      () => Promise.reject(dropped('EHOSTUNREACH', 'read')),
      () => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: { code: 'UND_ERR_SOCKET' } })),
    ]
    for (const first of unclear) {
      const w = world({ onRun: (_, n) => (n === 1 ? first() : finished('once')) })
      const sandbox = await w.provider.instances.create()
      await settle()
      expect((await sandbox.runCommand('echo x >> f')).stdout).toBe('once')
      expect(new Set(w.runs.map(r => r.run_key)).size).toBe(1)
      expect(w.count('/boxes/1/run')).toBe(0)
      vi.unstubAllGlobals()
    }
  })

  it('queues for a machine another client keeps busy, before and after a broken connection', async () => {
    const busy = () => json(409, { error: 'BOX_BUSY', command_started: false, retry_safe: true })
    for (const steps of [[busy, busy], [() => Promise.reject(dropped()), busy, () => new Response('', { status: 429 })]]) {
      const w = world({ onRun: (_, n) => (steps[n - 1] ? steps[n - 1]() : finished('mine')) })
      const sandbox = await w.provider.instances.create()
      await settle()
      expect((await sandbox.runCommand('id')).stdout).toBe('mine')
      expect(w.runs).toHaveLength(steps.length + 1)
      expect(w.count('/boxes/1/run')).toBe(0)
      vi.unstubAllGlobals()
    }
  })

  it('gives up on a busy machine without claiming that the command started', async () => {
    const w = world({ onRun: () => json(409, { error: 'BOX_BUSY', command_started: false, retry_safe: true }) })
    const sandbox = await w.provider.instances.create()
    await settle()
    vi.useFakeTimers()
    const failed = expect(sandbox.runCommand('id', { timeout: 5_000 })).rejects.toThrow(/BOX_BUSY$/)
    await vi.advanceTimersByTimeAsync(70_000)
    await failed
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('takes as many new tokens as a long command needs', async () => {
    const w = world({
      onRun: (_, n) => ([2, 4, 6].includes(n) ? json(401, { error: 'TOKEN_EXPIRED' }) : n < 8 ? json(202, { status: 'running', command_started: true }) : finished('slow')),
    })
    const sandbox = await w.provider.instances.create()
    await settle()
    expect((await sandbox.runCommand('make')).stdout).toBe('slow')
    expect(w.count('POST api.test /api/v1/boxes/1/direct')).toBe(3)
    expect(new Set(w.runs.map(r => r.run_key)).size).toBe(1)
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('waits for a token while the API is down, without pressing it', async () => {
    let asked = 0
    let renewed = false
    const w = world({
      grantFails: () => !(renewed = ++asked === 3),
      onRun: (_, n) => (n === 1 ? json(202, { status: 'running', command_started: true }) : renewed ? finished('slow') : json(401, { error: 'TOKEN_EXPIRED' })),
    })
    const sandbox = await w.provider.instances.create()
    await settle()
    vi.useFakeTimers()
    const out = sandbox.runCommand('make')
    await vi.advanceTimersByTimeAsync(50_000)
    expect(asked).toBe(1)
    await vi.advanceTimersByTimeAsync(90_000)
    expect((await out).stdout).toBe('slow')
    expect(asked).toBe(3)
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('does not flood the API with token requests when the server refuses every token', async () => {
    let refused = false
    const w = world({ onRun: (_, n) => (n === 1 ? json(202, { status: 'running', command_started: true }) : ((refused = true), json(401, { error: 'INVALID_TOKEN' }))) })
    const sandbox = await w.provider.instances.create()
    await settle()
    vi.useFakeTimers()
    const out = sandbox.runCommand('make').catch(err => err)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(refused).toBe(true)
    expect(w.count('/boxes/1/direct')).toBeLessThanOrEqual(6)
    await vi.advanceTimersByTimeAsync(5 * 60_000)
    expect(String(await out)).toContain('may have started')
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('renews the token before it runs out while a command is running', async () => {
    const now = Date.now
    const w = world({
      onRun: async (_, n) => {
        await settle()
        // Eight of the token's ten minutes pass during the second wait.
        if (n === 2) vi.spyOn(Date, 'now').mockImplementation(() => now() + 8 * 60_000)
        return n < 5 ? json(202, { status: 'running', command_started: true }) : finished('slow')
      },
    })
    w.ttl.ms = 10 * 60_000
    const sandbox = await w.provider.instances.create()
    await settle()
    expect((await sandbox.runCommand('make', { timeout: 3_600_000 })).stdout).toBe('slow')
    expect(w.count('POST api.test /api/v1/boxes/1/direct')).toBe(1)
  })

  it('keeps asking for minutes, then reports the command as lost', async () => {
    const w = world({ onRun: () => Promise.reject(dropped()) })
    const sandbox = await w.provider.instances.create()
    await settle()
    vi.useFakeTimers()
    let over = false
    const failed = expect(sandbox.runCommand('id').finally(() => (over = true))).rejects.toThrow(/EXEC_CONNECTION_LOST.*may have started/)
    await vi.advanceTimersByTimeAsync(3.5 * 60_000)
    expect(over).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    await failed
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('goes back to the server after its restart, under its new name', async () => {
    let epoch = 'e1'
    const w = world({
      health: () => json(200, { ok: true, epoch }),
      onRun: r => (r.epoch === epoch ? finished('direct') : json(409, { error: 'AGENT_RESTARTED' })),
    })
    const sandbox = await w.provider.instances.create()
    await settle()
    epoch = 'e2'
    expect((await sandbox.runCommand('id')).stdout).toBe('api')
    await settle()
    expect((await sandbox.runCommand('id')).stdout).toBe('direct')
    expect(w.runs[1].epoch).toBe('e2')
  })

  it('stops offering commands to a server that no longer takes them', async () => {
    const w = world({ onRun: () => new Response('404 page not found', { status: 404 }) })
    const sandbox = await w.provider.instances.create()
    await settle()
    for (let i = 0; i < 3; i++) expect((await sandbox.runCommand('id')).stdout).toBe('api')
    expect(w.runs).toHaveLength(1)
  })

  it('survives a strange answer about the servers', async () => {
    const stray: unknown[] = []
    const onStray = (e: unknown) => stray.push(e)
    process.on('unhandledRejection', onStray)
    for (const urls of [undefined, null, 'https://node.test', { a: 1 }, [1, null, 'http://plain.test']]) {
      const w = world({ urls })
      const all = await Promise.all([1, 2].map(() => w.provider.instances.create()))
      await settle()
      expect((await all[0].runCommand('id')).stdout).toBe('direct')
      vi.unstubAllGlobals()
    }
    process.off('unhandledRejection', onStray)
    expect(stray).toEqual([])
  })

  it('does not ask for a command again after the computer slept: the server may have forgotten it', async () => {
    let started = 0
    const now = Date.now
    const w = world({
      onRun: (_, n) => {
        if (n > 1) return ++started, finished('twice')
        started++
        vi.spyOn(Date, 'now').mockImplementation(() => now() + 31 * 60_000)
        return Promise.reject(dropped())
      },
    })
    const sandbox = await w.provider.instances.create()
    await settle()
    await expect(sandbox.runCommand('echo x >> f', { timeout: 3_600_000 })).rejects.toThrow(/EXEC_CONNECTION_LOST.*may have started/)
    expect(started).toBe(1)
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('counts that silence from the request, not from an answer read after the sleep', async () => {
    const now = Date.now
    const w = world({
      onRun: (_, n) => {
        if (n > 1) return finished('twice')
        vi.spyOn(Date, 'now').mockImplementation(() => now() + 45 * 60_000)
        return json(202, { status: 'running', command_started: true })
      },
    })
    const sandbox = await w.provider.instances.create()
    await settle()
    await expect(sandbox.runCommand('echo x >> f', { timeout: 3_600_000 })).rejects.toThrow(/EXEC_CONNECTION_LOST.*may have started/)
    expect(w.runs).toHaveLength(1)
  })

  it('keeps the server for all when one hello of many fails', async () => {
    let n = 0
    let fail = () => {}
    const w = world({
      create: () => new Promise(resolve => setTimeout(resolve, 40)),
      health: () => (++n === 3 ? new Promise((_, reject) => (fail = () => reject(dropped()))) : json(200, { ok: true, epoch: 'e1' })),
    })
    const all = await Promise.all(Array.from({ length: 6 }, () => w.provider.instances.create()))
    fail()
    await settle()
    expect((await all[0].runCommand('id')).stdout).toBe('direct')
  })

  it('does not blame the server for one machine', async () => {
    const w = world({ onRun: (_, n) => (n === 1 ? json(409, { error: 'GUEST_UNVERIFIED', command_started: false, retry_safe: true }) : finished('direct')) })
    const [bad, good] = await Promise.all([1, 2].map(() => w.provider.instances.create()))
    await settle()
    expect((await bad.runCommand('id')).stdout).toBe('api')
    expect((await good.runCommand('id')).stdout).toBe('direct')
  })

  it('does not take what a command printed for the server’s word', async () => {
    const w = world({ onRun: () => json(500, { error: 'EXEC_FAILED', detail: 'exec channel: [uno:guest=not-started] [uno:guest=started]', command_started: true }) })
    const sandbox = await w.provider.instances.create()
    await settle()
    await expect(sandbox.runCommand('x')).rejects.toThrow(/may have started/)
    expect(w.count('/boxes/1/run')).toBe(0)
  })

  it('stops trusting a server that failed, for new machines too, and comes back once it answers', async () => {
    let up = true
    const w = world({
      health: () => (up ? json(200, { ok: true, epoch: 'e1' }) : json(502, {})),
      onRun: () => (up ? finished('direct') : Promise.reject(dropped('ECONNREFUSED', 'connect'))),
    })
    const first = await w.provider.instances.create()
    await settle()
    up = false
    expect((await first.runCommand('id')).stdout).toBe('api')
    const second = await w.provider.instances.create()
    await settle()
    expect((await second.runCommand('id')).stdout).toBe('api')
    expect(w.runs).toHaveLength(1)
    up = true
    const now = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 61_000)
    for (const sandbox of [first, second]) {
      expect((await sandbox.runCommand('id')).stdout).toBe('api') // asks for a token meanwhile
      await settle()
      expect((await sandbox.runCommand('id')).stdout).toBe('direct')
    }
  })

  it('gets a new token by itself after an idle time longer than the old one', async () => {
    const w = world()
    const sandbox = await w.provider.instances.create()
    await settle()
    const now = Date.now
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 20 * 60_000)
    expect((await sandbox.runCommand('id')).stdout).toBe('api')
    await settle()
    expect((await sandbox.runCommand('id')).stdout).toBe('direct')
  })

  it('keeps the channel after a command with a bad environment', async () => {
    const w = world({ onRun: (_, n) => (n === 1 ? json(400, { error: 'INVALID_ENV', command_started: false, retry_safe: true }) : finished('direct')) })
    const sandbox = await w.provider.instances.create()
    await settle()
    expect((await sandbox.runCommand('id')).stdout).toBe('api')
    expect((await sandbox.runCommand('id')).stdout).toBe('direct')
  })
})
