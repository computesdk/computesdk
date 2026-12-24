import { Sandbox, SandboxTimeout } from '@pandastack/sdk'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { pandastack, pandastackMetadata } from '../index'

type Call = { method: string; path: string; query: URLSearchParams; body: any; auth: string | null }
type Answer = { status?: number; body?: unknown }

const HOUR = 3_600_000
let calls: Call[]
let routes: Record<string, (call: Call) => Answer>
let commands: Array<{ line: string; options: any }>
let run: (options: any) => Promise<number>

const info = (over: Record<string, unknown> = {}) => ({
  id: 'sb-1', template: 'code-interpreter', status: 'running', cpu: 8, memory_mb: 2048, created_at: '2026-12-24T00:00:00Z', ...over,
})

beforeEach(() => {
  calls = []
  commands = []
  run = async () => 0
  routes = {
    'POST /v1/sandboxes': () => ({ status: 201, body: info() }),
    'PUT /v1/sandboxes/sb-1/fs': () => ({ body: { path: 'x', bytes: 1 } }),
    'DELETE /v1/sandboxes/sb-1': () => ({ status: 204 }),
  }
  vi.stubGlobal('fetch', vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const raw = init.body
    const call: Call = {
      method: init.method ?? 'GET',
      path: url.pathname,
      query: url.searchParams,
      body: typeof raw === 'string' && raw.startsWith('{') ? JSON.parse(raw) : raw,
      auth: new Headers(init.headers).get('authorization'),
    }
    calls.push(call)
    const { status = 200, body } = (routes[`${call.method} ${call.path}`] ?? (() => ({ status: 404, body: { error: 'not found' } })))(call)
    return new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  }))
  vi.spyOn(Sandbox.prototype, 'spawn').mockImplementation(async (line: any, options: any) => {
    commands.push({ line, options })
    const exit = run(options)
    exit.catch(() => undefined)
    return { closeStdin: async () => undefined, wait: () => exit, close: () => undefined } as any
  })
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const provider = (config = {}) => pandastack({ apiKey: 'pds_test', apiUrl: 'https://api.test', ...config })
const created = () => calls.find((c) => c.method === 'POST' && c.path === '/v1/sandboxes')!.body

describe('config', () => {
  it('names the variable when the API key is missing', async () => {
    vi.stubEnv('PANDASTACK_API_KEY', '')
    await expect(pandastack().instances.create()).rejects.toThrow(/PANDASTACK_API_KEY/)
    expect(calls).toHaveLength(0)
  })

  it('reads the API key from the environment', async () => {
    vi.stubEnv('PANDASTACK_API_KEY', 'pds_env')
    await pandastack({ apiUrl: 'https://api.test' }).instances.create()
    expect(calls[0].auth).toBe('Bearer pds_env')
  })
})

describe('create', () => {
  it('sends the timeout as a deadline, with an idle limit that cannot come first', async () => {
    await provider().instances.create({ timeout: 90_500 })
    expect(created()).toMatchObject({ template: 'code-interpreter', max_lifetime_seconds: 91, ttl_seconds: 91 })
  })

  it('takes the timeout from the create, then the config, then one hour', async () => {
    await provider().instances.create()
    expect(created().max_lifetime_seconds).toBe(3600)
    calls = []
    await provider({ timeout: 60_000 }).instances.create()
    expect(created().max_lifetime_seconds).toBe(60)
  })

  it('passes a timeout above the plan limit on unchanged', async () => {
    await provider().instances.create({ timeout: 100 * 24 * HOUR })
    expect(created().max_lifetime_seconds).toBe(100 * 24 * 3600)
  })

  it('gives a sandbox made from a snapshot a deadline too', async () => {
    await provider().instances.create({ snapshotId: 'snap-1', timeout: 60_000 })
    expect(created()).toMatchObject({ from_snapshot: 'snap-1', max_lifetime_seconds: 60 })
  })

  it('waits longer than the SDK default for a create', async () => {
    const wait = vi.spyOn(globalThis, 'setTimeout')
    await provider().instances.create({ snapshotId: 'snap-1' })
    expect(wait.mock.calls.map((c) => c[1])).toContain(180_000)
  })

  it('picks the template from the create, then the config', async () => {
    await provider({ template: 'base' }).instances.create()
    expect(created().template).toBe('base')
    calls = []
    await provider({ template: 'base' }).instances.create({ templateId: 'agent' })
    expect(created().template).toBe('agent')
  })

  it('sends metadata as text', async () => {
    await provider().instances.create({ name: 'job', metadata: { run: 7, who: 'ci', none: undefined } })
    expect(created().metadata).toEqual({ run: '7', who: 'ci', name: 'job', 'computesdk.timeout_ms': String(HOUR) })
  })

  it('stores envs in the sandbox, quoted', async () => {
    await provider().instances.create({ envs: { A: `it's $x`, B: 'two\nlines' } })
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.query.get('path')).toBe('/etc/computesdk.env')
    expect(put.body).toBe(`export A='it'\\''s $x'\nexport B='two\nlines'\n`)
  })

  it('refuses a bad env name before creating anything', async () => {
    await expect(provider().instances.create({ envs: { 'A;reboot': '1' } })).rejects.toThrow(/Invalid environment variable name/)
    expect(calls).toHaveLength(0)
  })

  it('deletes the sandbox when its envs cannot be stored', async () => {
    routes['PUT /v1/sandboxes/sb-1/fs'] = () => ({ status: 400, body: { error: 'no' } })
    await expect(provider().instances.create({ envs: { A: '1' } })).rejects.toThrow()
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', path: '/v1/sandboxes/sb-1' })
  })

  it('refuses volumes and standard sizes', async () => {
    await expect(provider().instances.create({ volumes: [{ volume: 'v', mountPath: '/v' }] })).rejects.toThrow(/volumes/)
    await expect(provider().instances.create({ sizeClass: 'md' })).rejects.toThrow(/templateId/)
    expect(calls).toHaveLength(0)
  })
})

describe('getById, list and destroy', () => {
  it('returns null for a sandbox that is gone', async () => {
    expect(await provider().instances.getById('nope')).toBeNull()
    routes['GET /v1/sandboxes/sb-1'] = () => ({ body: info({ status: 'deleted' }) })
    expect(await provider().instances.getById('sb-1')).toBeNull()
  })

  it('never lists hosted apps or managed databases', async () => {
    routes['GET /v1/sandboxes'] = () => ({
      body: [
        info(),
        info({ id: 'app-vm', template: 'base', metadata: { kind: 'app' } }),
        info({ id: 'app-vm-2', template: 'base', metadata: { 'app.id': 'x' } }),
        info({ id: 'app-vm-3', template: 'app-abc-seed' }),
        info({ id: 'db', template: 'postgres-16-4g' }),
        info({ id: 'db-2', template: 'postgres-17' }),
        info({ id: 'gone', status: 'deleted' }),
      ],
    })
    expect((await provider().instances.list()).map((s) => s.instanceId)).toEqual(['sb-1'])
  })

  it('treats a sandbox that is already gone as destroyed, and reports other failures', async () => {
    await expect(provider().instances.destroy('nope')).resolves.toBeUndefined()
    routes['DELETE /v1/sandboxes/sb-1'] = () => ({ status: 500, body: { error: 'boom' } })
    await expect(provider().instances.destroy('sb-1')).rejects.toThrow(/boom/)
  })
})

describe('runCommand', () => {
  it('returns the output and streams it', async () => {
    run = async (o) => { o.onStdout('a'); o.onStdout('b'); o.onStderr('c'); return 3 }
    const sandbox = await provider().instances.create()
    const seen: string[] = []
    const result = await sandbox.runCommand('x', { onStdout: (s) => seen.push(s) })
    expect(result).toMatchObject({ stdout: 'ab', stderr: 'c', exitCode: 3 })
    expect(seen).toEqual(['a', 'b'])
  })

  it('quotes cwd and env, and runs the command as written', async () => {
    const sandbox = await provider().instances.create()
    await sandbox.runCommand('echo "$A" | wc -c', { cwd: `/a b/it's`, env: { A: '$(id)' } })
    const { line } = commands[0]
    expect(line).toContain(`export A='$(id)'\n`)
    expect(line).toContain(`cd -- '/a b/it'\\''s' || exit $?\n`)
    expect(line.endsWith('\necho "$A" | wc -c')).toBe(true)
  })

  it('reports a timeout as exit code 124 with the output so far', async () => {
    run = async (o) => { o.onStdout('partial'); throw new SandboxTimeout('timeout') }
    const sandbox = await provider().instances.create()
    const result = await sandbox.runCommand('sleep 9', { timeout: 1500 })
    expect(commands[0].options.timeoutSeconds).toBe(1.5)
    expect(result).toMatchObject({ exitCode: 124, stdout: 'partial' })
    expect(result.stderr).toMatch(/timed out after 1500ms/)
  })

  it('throws when the connection is lost, rather than inventing an exit code', async () => {
    run = async () => { throw new Error('connection lost') }
    const sandbox = await provider().instances.create()
    await expect(sandbox.runCommand('x')).rejects.toThrow('connection lost')
  })

  it('detaches a background command', async () => {
    const sandbox = await provider().instances.create()
    await sandbox.runCommand('server', { background: true })
    expect(commands[0].line).toMatch(/^setsid sh -c '[\s\S]*server' >\/dev\/null 2>&1 <\/dev\/null &$/)
  })
})

describe('getInfo, getUrl, pause and resume', () => {
  it('maps the status and the lifetime', async () => {
    const sandbox = await provider().instances.create()
    const answer = (status: string) => {
      routes['GET /v1/sandboxes/sb-1'] = () => ({ body: info({ status, metadata: { 'computesdk.timeout_ms': '60000', run: '7' } }) })
    }
    answer('running')
    expect(await sandbox.getInfo()).toMatchObject({ id: 'sb-1', provider: 'pandastack', status: 'running', timeout: 60_000, metadata: { run: '7', memoryMb: 2048 } })
    answer('hibernated')
    expect((await sandbox.getInfo()).status).toBe('stopped')
    answer('failed')
    expect((await sandbox.getInfo()).status).toBe('error')
  })

  it('makes a preview URL', async () => {
    const sandbox = await provider({ apiUrl: 'https://api.pandastack.ai' }).instances.create()
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://3000-sb-1.pandastack.ai')
    expect(await sandbox.getUrl({ port: 3000, protocol: 'wss' })).toMatch(/^wss:\/\/3000-sb-1/)
  })

  it('pauses and resumes', async () => {
    routes['POST /v1/sandboxes/sb-1/pause'] = routes['POST /v1/sandboxes/sb-1/resume'] = () => ({ status: 204 })
    const sandbox = await provider().instances.create()
    await sandbox.pause!()
    await sandbox.resume!()
    expect(calls.slice(-2).map((c) => c.path)).toEqual(['/v1/sandboxes/sb-1/pause', '/v1/sandboxes/sb-1/resume'])
  })
})

describe('declarations', () => {
  it('declares the lifetime of the plan', () => {
    expect(provider().instances.lifetime).toMatchObject({ maxMs: HOUR, defaultMs: HOUR, extendable: false })
    expect(provider({ lifetimePlan: 'pro' }).instances.lifetime).toMatchObject({ maxMs: 7 * 24 * HOUR })
    expect(() => provider({ lifetimePlan: 'gold' })).toThrow(/lifetimePlan/)
  })

  it('publishes the same declarations without the SDK', () => {
    const made = provider({ lifetimePlan: 'team' }).instances
    const metadata = pandastackMetadata({ lifetimePlan: 'team' }).sandbox
    expect(metadata.lifetime).toEqual(made.lifetime)
    expect(metadata.pause).toEqual(made.pause)
    expect(metadata.commandLimit).toEqual(made.commandLimit)
  })
})
