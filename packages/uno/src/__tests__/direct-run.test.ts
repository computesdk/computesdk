import { afterEach, describe, expect, it, vi } from 'vitest'
import { uno } from '../index'

const api = 'https://api.test'
const node = 'https://node.test'
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })
const finished = (stdout: string) => json(200, { status: 'finished', exit_code: 0, stdout, stderr: '', command_started: true, via: 'direct' })
const dropped = (code = 'ECONNRESET') => Object.assign(new TypeError('fetch failed'), { cause: { code } })

interface Run {
  cmd: string
  run_key?: string
  epoch?: string
}

/** An API that sends the channel along with a created machine, and that machine's server. */
function world(o: { direct?: boolean; epoch?: string; health?: () => Response | Promise<Response>; onRun?: (r: Run, n: number) => Response | Promise<Response>; create?: () => Promise<void> } = {}) {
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
    if (u.pathname === '/api/v1/direct') return o.direct === false ? json(404, { error: 'DIRECT_NOT_AVAILABLE' }) : json(200, { urls: [node] })
    if (u.pathname === '/api/v1/boxes') {
      expect(u.searchParams.get('direct')).toBe('true')
      // Only a person can say that a person agreed.
      expect(url).not.toContain('human_confirmed')
      await o.create?.()
      const box = { id: ++id, name: 'b', status: 'running', provision_state: 'ready', vcpu: 2, ram_mb: 2048, disk_gb: 10, created_at: '2026-12-25T00:00:00Z' }
      return json(201, o.direct === false ? box : { ...box, direct: grant() })
    }
    if (/^\/api\/v1\/boxes\/\d+\/direct$/.test(u.pathname)) return json(200, grant())
    if (/^\/api\/v1\/boxes\/\d+\/run$/.test(u.pathname)) return json(200, { status: 'finished', exit_code: 0, stdout: 'api', stderr: '' })
    if (init.method === 'DELETE') return json(200, {})
    if (u.pathname === '/direct/v1/health') return o.health ? o.health() : json(200, { ok: true, node_id: 5, epoch: o.epoch ?? 'e1' })
    if (u.pathname === '/direct/v1/run') {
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
    for (const health of [() => Promise.reject(dropped('ECONNREFUSED')), () => json(502, {}), () => json(200, { ok: true })]) {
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
      () => json(500, { error: 'EXEC_FAILED', detail: 'exec channel [uno:guest=not-started]' }),
      () => Promise.reject(dropped('ECONNREFUSED')),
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
})
