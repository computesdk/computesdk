import { describe, expect, it, vi, afterEach } from 'vitest'
import { createServer } from 'node:http'
import http2 from 'node:http2'
import tls from 'node:tls'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProviderTestSuite } from '@computesdk/test-utils'
import { kedge } from '../index'

runProviderTestSuite({
  name: 'kedge',
  provider: kedge({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  ports: [3000, 8080],
  skipIntegration: !process.env.KEDGE_API_KEY,
})

interface RecordedCall {
  url: string
  method: string
  headers: Record<string, string>
  body: Record<string, unknown> & { cmd: string[]; ttl_seconds?: number; runtime?: string; timeout?: number }
  rawBody?: BodyInit
}

/** Installs a fetch stub and records every call the provider makes. */
function mockKedgeApi(handler: (call: RecordedCall) => { status?: number; body?: unknown; rawText?: string }) {
  const calls: RecordedCall[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { method?: string; headers?: Record<string, string>; body?: BodyInit } = {}) => {
      const isJson = init.headers?.['Content-Type'] === 'application/json'
      const call: RecordedCall = {
        url: String(url),
        method: init.method ?? 'GET',
        headers: init.headers ?? {},
        body: isJson ? JSON.parse(String(init.body)) : {},
        rawBody: init.body,
      }
      calls.push(call)
      const { status = 200, body, rawText } = handler(call)
      return {
        ok: status >= 200 && status < 300,
        status,
        statusText: String(status),
        text: async () => rawText ?? JSON.stringify(body) ?? '',
      }
    })
  )
  return calls
}

const SANDBOX_RECORD = {
  id: 'sbx_test',
  runtime: 'node20',
  status: 'running',
  created_at: '2026-01-01T00:00:00Z',
  expires_at: '2026-01-01T00:05:00Z',
}

const CONFIG = { apiKey: 'test-token', baseUrl: 'https://kedge.example/api' }

describe('kedge wire mapping', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  it.each([false, true])('lists dotfiles and whitespace intact with portable fallback %s', async fallback => {
    const dir = mkdtempSync(join(tmpdir(), 'kedge-list-'))
    try {
      const name = ' .file  with\ntab\t '
      writeFileSync(join(dir, name), 'abc')
      mkdirSync(join(dir, '.hidden'))
      mockKedgeApi(call => {
        if (!call.url.endsWith('/exec')) return { status: 201, body: SANDBOX_RECORD }
        const [sh, flag, script] = call.body.cmd
        const prelude = fallback ? 'find() { return 1; }; ' : ''
        const stdout = execFileSync(sh, [flag, prelude + script], { encoding: 'utf8', timeout: 200 })
        return { body: { stdout, stderr: '', exit_code: 0 } }
      })
      const sandbox = await kedge(CONFIG).instances.create()
      const entries = await sandbox.filesystem.readdir(dir)
      expect(entries).toHaveLength(2)
      expect(entries).toContainEqual(expect.objectContaining({ name, size: 3, type: 'file' }))
      expect(entries).toContainEqual(expect.objectContaining({ name: '.hidden', type: 'directory' }))
    } finally {
      rmSync(dir, { force: true, recursive: true })
    }
  })

  const DIRECT = 'https://host1.example/secret'

  it('sends everything after create to the direct URL, without the API token', async () => {
    const calls = mockKedgeApi(call => {
      if (call.url.endsWith('/preview')) return { body: { url: 'https://preview.example' } }
      if (call.url.endsWith('/snapshots')) return { body: { ...SANDBOX_RECORD, id: 'snp_1' } }
      if (call.url.endsWith('/exec')) return { body: { exit_code: 0 } }
      if (call.url.includes('/files?')) return { rawText: 'text' }
      return { body: { ...SANDBOX_RECORD, direct_url: DIRECT } }
    })
    const provider = kedge(CONFIG)
    const sandbox = await provider.instances.create()
    expect(JSON.stringify(sandbox.getInstance())).not.toContain('secret')
    await sandbox.runCommand('true')
    await sandbox.filesystem.writeFile('/a', 'x')
    await sandbox.filesystem.writeFile('/b', 'x'.repeat(1024 * 1024))
    expect(await sandbox.filesystem.readFile('/a')).toBe('text')
    await sandbox.filesystem.remove('/a')
    await sandbox.getInfo()
    await sandbox.pause?.()
    await sandbox.resume?.()
    await sandbox.getUrl({ port: 3000 })
    await provider.snapshot!.create(sandbox.instanceId)
    await provider.instances.getById(sandbox.instanceId)
    await provider.instances.destroy(sandbox.instanceId)
    const [create, ...rest] = calls
    expect(create.url).toBe('https://kedge.example/api/sandboxes')
    expect(rest.map(c => `${c.method} ${c.url.replace(DIRECT, '')}`)).toEqual([
      'POST /exec', 'PUT /files?path=%2Fa', 'POST /files?path=%2Fb&size=1048576', 'GET /files?path=%2Fa',
      'DELETE /files?path=%2Fa', 'GET ', 'POST /pause', 'POST /resume', 'POST /preview', 'POST /snapshots', 'GET ',
      // getById also restores the saved egress policy.
      'GET /files?path=%2Ftmp%2Fcomputesdk-egress%2Fcurrent.json', 'DELETE ',
    ])
    for (const call of rest) expect(call.headers).not.toHaveProperty('Authorization')
    await provider.instances.getById(sandbox.instanceId)
    expect(calls[14].url).toBe('https://kedge.example/api/sandboxes/sbx_test')
  })

  it.each([
    ['expired', undefined],
    ['refused', { syscall: 'connect', code: 'ECONNREFUSED' }],
    ['unresolved', { syscall: 'getaddrinfo', code: 'ENOTFOUND' }],
    ['blocked by a proxy', { code: 'UND_ERR_ABORTED', message: 'Proxy response (403) !== 200 when HTTP Tunneling' }],
    ['untrusted', { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' }],
    ['for another host', { code: 'ERR_TLS_CERT_ALTNAME_INVALID' }],
  ])('sends a command to the API when the direct URL is %s', async (_name, cause) => {
    const calls = mockKedgeApi(call => {
      if (!call.url.startsWith(DIRECT)) return { body: { ...SANDBOX_RECORD, direct_url: DIRECT, exit_code: 0 } }
      if (cause) throw Object.assign(new TypeError('fetch failed'), { cause })
      return { status: 401 }
    })
    const sandbox = await kedge(CONFIG).instances.create()
    await sandbox.runCommand('true')
    await sandbox.runCommand('true')
    const api = 'https://kedge.example/api/sandboxes/sbx_test/exec'
    expect(calls.slice(1).map(c => c.url)).toEqual([`${DIRECT}/exec`, api, api])
    for (const call of calls.slice(2)) expect(call.headers).toMatchObject({ Authorization: 'Bearer test-token' })
  })

  it('after a lost connection, repeats a read but nothing that changes the sandbox', async () => {
    const calls = mockKedgeApi(call => {
      if (call.url.startsWith(DIRECT)) throw Object.assign(new TypeError(`error sending request for url (${call.url})`), { cause: { code: 'ECONNRESET', syscall: 'read' } })
      return { body: { ...SANDBOX_RECORD, direct_url: DIRECT, exit_code: 0 } }
    })
    const sandbox = await kedge(CONFIG).instances.create()
    const error = await sandbox.runCommand('true').catch(e => e)
    expect(error.message).toBe('Kedge request to sandbox sbx_test failed: Lost the connection to the sandbox host (ECONNRESET)')
    expect(String(error.stack)).not.toContain('secret')
    expect(calls).toHaveLength(2)

    const api = 'https://kedge.example/api/sandboxes/sbx_test'
    await sandbox.runCommand('true')
    expect(calls[2].url).toBe(`${api}/exec`)
    await sandbox.getInfo()
    await sandbox.getInfo()
    expect(calls.slice(3).map(c => c.url)).toEqual([api, DIRECT, api])
    await expect(sandbox.filesystem.writeFile('/a', 'x')).rejects.toThrow('ECONNRESET')
    expect(calls).toHaveLength(7)
  })

  it('preserves literal text and the previous file if a shell upload fails midway', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kedge-write-'))
    try {
      mockKedgeApi(call => {
        if (call.url.includes('/files?')) return { status: 501 }
        if (!call.url.endsWith('/exec')) return { body: SANDBOX_RECORD }
        const [sh, flag, script] = call.body.cmd
        if (script.includes('fail-here')) return { body: { exit_code: 1, stderr: 'disk full' } }
        const stdout = execFileSync(sh, [flag, script], { encoding: 'utf8', timeout: 200 })
        return { body: { stdout, exit_code: 0 } }
      })
      const { filesystem } = await kedge(CONFIG).instances.create()
      const file = join(dir, 'a $value', 'a "quote"')
      const original = 'hello\n$HOME "quotes" `text` %s \\'
      const text = '界'.repeat(50 * 1024) + original
      await filesystem.writeFile(file, original)
      await expect(filesystem.writeFile(file, text + 'fail-here')).rejects.toThrow('disk full')
      expect(readFileSync(file, 'utf8')).toBe(original)
      await filesystem.writeFile(file, text)
      expect(readFileSync(file, 'utf8')).toBe(text)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('streams large uploads with an exact byte length across a split emoji', async () => {
    vi.stubGlobal('process', Object.create(process, { getBuiltinModule: { value: undefined } }))
    const calls = mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    const text = 'a'.repeat(256 * 1024 - 1) + '🌍' + 'β'.repeat(768 * 1024)
    await sandbox.filesystem.writeFile('/tmp/large', text)
    const put = calls.find(call => call.method === 'PUT')!
    expect(put.headers['Content-Length']).toBe(String(Buffer.byteLength(text)))
    expect(put.rawBody).toBeInstanceOf(ReadableStream)
    expect(await new Response(put.rawBody).text()).toBe(text)
  })

  const zstd = process.getBuiltinModule?.('node:zlib') as { zstdDecompressSync?: (data: Buffer) => Buffer } | undefined
  it.skipIf(!zstd?.zstdDecompressSync)('streams checksummed zstd with the uncompressed UTF-8 size', async () => {
    const calls = mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    const text = 'a'.repeat(256 * 1024 - 1) + '🌍' + 'β'.repeat(512 * 1024)
    await sandbox.filesystem.writeFile('/tmp/large', text)
    const post = calls[1]
    expect(post.method).toBe('POST')
    expect(post.headers['Content-Encoding']).toBe('zstd')
    expect(post.headers['Content-Length']).toBeUndefined()
    expect(new URL(post.url).searchParams.get('size')).toBe(String(Buffer.byteLength(text)))
    const frame = Buffer.from(await new Response(post.rawBody).arrayBuffer())
    expect(frame[4] & 4).toBe(4)
    expect(zstd!.zstdDecompressSync!(frame).toString()).toBe(text)
  })

  it.skipIf(!zstd?.zstdDecompressSync)('uses raw PUT only if the server refuses POST', async () => {
    mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    const text = 'x'.repeat(1024 * 1024)
    const methods: string[] = []
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      methods.push(init.method!)
      const body = await new Response(init.body).arrayBuffer()
      if (init.method === 'POST') return new Response(null, { status: 405 })
      expect(Buffer.from(body).toString()).toBe(text)
      return new Response(null, { status: 200 })
    })
    vi.stubGlobal('fetch', send)
    await sandbox.filesystem.writeFile('/tmp/file', text)
    expect(methods).toEqual(['POST', 'PUT'])
    send.mockResolvedValueOnce(new Response('invalid', { status: 400 }))
    await expect(sandbox.filesystem.writeFile('/tmp/file', text)).rejects.toThrow('400')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('rebuilds a streamed upload on failed dial, without replaying uncertain writes', async () => {
    vi.stubGlobal('process', Object.create(process, { getBuiltinModule: { value: undefined } }))
    mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    const text = 'x'.repeat(1024 * 1024)
    const dial = Object.assign(new Error('timeout'), { syscall: 'connect' })
    const send = vi.fn(async (_url: string, init: RequestInit) => {
      expect(await new Response(init.body).text()).toBe(text)
      if (send.mock.calls.length === 1) throw Object.assign(new TypeError('fetch failed'), { cause: { errors: [dial] } })
      return new Response(null, { status: 204 })
    })
    vi.stubGlobal('fetch', send)
    await sandbox.filesystem.writeFile('/tmp/file', text)
    expect(send).toHaveBeenCalledTimes(2)
    send.mockRejectedValueOnce(Object.assign(new TypeError('fetch failed'), { cause: new Error('socket closed') }))
    await expect(sandbox.filesystem.writeFile('/tmp/file', text)).rejects.toThrow('fetch failed')
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('reads, writes and removes files via the native /files endpoint', async () => {
    const calls = mockKedgeApi(call => {
      if (call.url.includes('/files?')) {
        if (call.method === 'PUT') return { status: 200, body: { ok: true } }
        if (call.method === 'GET') return { status: 200, rawText: 'binary-safe payload\n' }
        if (call.method === 'DELETE') return { status: 204 }
      }
      return { status: 201, body: SANDBOX_RECORD }
    })
    const sandbox = await kedge(CONFIG).instances.create()
    await sandbox.filesystem.writeFile('/tmp/my file.txt', 'hello 🌍')
    expect(await sandbox.filesystem.readFile('/tmp/my file.txt')).toBe('binary-safe payload\n')
    await sandbox.filesystem.remove('/tmp/my file.txt')

    const fileCalls = calls.filter(c => c.url.includes('/files?'))
    expect(fileCalls.map(c => c.method)).toEqual(['PUT', 'GET', 'DELETE'])
    expect(fileCalls[0].url).toBe('https://kedge.example/api/sandboxes/sbx_test/files?path=%2Ftmp%2Fmy%20file.txt')
    expect(fileCalls[0].rawBody).toBe('hello 🌍')
    expect(fileCalls[0].headers['Content-Length']).toBeUndefined()
  })

  it.each([
    ['22.24.0', '6.29.2', undefined],
    ['24.0.0', '7.8.0', undefined],
    ['24.12.0', '7.16.0', 'zstd'],
  ])('negotiates file compression with Node %s and Undici %s', async (node, undici, encoding) => {
    const calls = mockKedgeApi(call => call.url.includes('/files?')
      ? { rawText: 'payload' }
      : { status: 201, body: SANDBOX_RECORD })
    const sandbox = await kedge(CONFIG).instances.create()
    vi.stubGlobal('process', Object.create(process, { versions: { value: { node, undici } } }))
    expect(await sandbox.filesystem.readFile('/tmp/file')).toBe('payload')
    expect(calls[1].headers['Accept-Encoding']).toBe(encoding)
  })

  it('rejects invalid environment names before dispatch', async () => {
    const calls = mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    await expect(sandbox.runCommand('true', { env: { 'bad name': 'value' } })).rejects.toThrow(/environment/)
    expect(calls).toHaveLength(1)
  })

  it('does not report success for a missing exit code', async () => {
    mockKedgeApi(call => ({ body: call.url.endsWith('/exec') ? { error: 'aborted' } : SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    expect(await sandbox.runCommand('true')).toMatchObject({ exitCode: 1, stderr: 'aborted' })
  })

  it('only treats HTTP 404 as a missing sandbox', async () => {
    mockKedgeApi(() => ({ status: 500, body: { error: 'backend failed (404)' } }))
    await expect(kedge(CONFIG).instances.getById('sbx')).rejects.toThrow(/500/)
  })

  it('supports plain HTTP loopback endpoints for create, exec and destroy', async () => {
    const calls: string[] = []
    const server = createServer((req, res) => {
      calls.push(`${req.method} ${req.url} ${req.headers.authorization}`)
      req.resume()
      req.on('end', () => {
        if (req.method === 'DELETE') res.writeHead(204).end()
        else if (req.url?.endsWith('/exec')) res.end(JSON.stringify({ stdout: '✓', exit_code: 7 }))
        else res.writeHead(201).end(JSON.stringify(SANDBOX_RECORD))
      })
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    try {
      const { port } = server.address() as { port: number }
      const provider = kedge({ apiKey: 'local', baseUrl: `http://127.0.0.1:${port}/api` })
      const sandbox = await provider.instances.create()
      expect(await sandbox.runCommand('echo ✓')).toMatchObject({ stdout: '✓', exitCode: 7 })
      await sandbox.destroy()
      expect(calls).toEqual([
        'POST /api/sandboxes Bearer local',
        'POST /api/sandboxes/sbx_test/exec Bearer local',
        'DELETE /api/sandboxes/sbx_test Bearer local',
      ])
    } finally {
      server.close()
      server.closeAllConnections()
    }
  })

  it('creates a sandbox with a bearer token and a second-granularity TTL', async () => {
    const calls = mockKedgeApi(() => ({ status: 201, body: SANDBOX_RECORD }))
    const provider = kedge(CONFIG)

    const sandbox = await provider.instances.create({ timeout: 120_000 })

    expect(sandbox.instanceId).toBe('sbx_test')
    expect(JSON.stringify(sandbox.getInstance())).not.toContain(CONFIG.apiKey)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('https://kedge.example/api/sandboxes')
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers.Authorization).toBe('Bearer test-token')
    expect(calls[0].body.ttl_seconds).toBe(120)
    expect(calls[0].body.runtime).toBe('node20')
  })

  it('sends a shell string to the guest as argv and converts the exec timeout', async () => {
    const calls = mockKedgeApi((call) =>
      call.url.endsWith('/exec')
        ? { body: { stdout: 'v22.19.0\n', stderr: '', exit_code: 0 } }
        : { status: 201, body: SANDBOX_RECORD }
    )
    const provider = kedge(CONFIG)
    const sandbox = await provider.instances.create()

    const result = await sandbox.runCommand('node -v', { timeout: 29_400 })

    expect(result.stdout).toBe('v22.19.0\n')
    expect(result.exitCode).toBe(0)
    const exec = calls.find((c) => c.url.endsWith('/exec'))!
    expect(exec.url).toBe('https://kedge.example/api/sandboxes/sbx_test/exec')
    expect(exec.body.cmd).toEqual(['sh', '-c', 'node -v'])
    expect(exec.body.timeout).toBe(30)
  })

  it('applies cwd and env to the whole command and stops if cd fails', async () => {
    const calls = mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    const run = async (cwd: string) => {
      await sandbox.runCommand('pwd; echo "$FOO"', { cwd, env: { FOO: 'a "$value"' } })
      const [sh, ...args] = calls[calls.length - 1].body.cmd
      return spawnSync(sh, args, { encoding: 'utf8', timeout: 250 })
    }
    expect((await run('/')).stdout).toBe('/\na "$value"\n')
    const failed = await run('/dev/null/invalid')
    expect(failed.status).toBeGreaterThan(0)
    expect(failed.stdout).toBe('')
  })

  it('runs a failing background command exactly once', async () => {
    const calls = mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const sandbox = await kedge(CONFIG).instances.create()
    const dir = mkdtempSync(join(tmpdir(), 'kedge-bg-'))
    try {
      await sandbox.runCommand('echo run >> count; exit 1', { background: true })
      const [sh, flag, script, ...args] = calls[1].body.cmd
      execFileSync(sh, [flag, script + ' wait', ...args], { cwd: dir, timeout: 250 })
      expect(readFileSync(join(dir, 'count'), 'utf8')).toBe('run\n')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('fails immediately when a live sandbox holds the requested volume', async () => {
    const calls = mockKedgeApi(() => ({
      status: 409,
      body: { error: 'volume is currently attached to a sandbox' },
    }))
    await expect(kedge(CONFIG).instances.create({
      volumes: [{ volume: { id: 'vol1_xyz', name: 'data' }, mountPath: '/mnt/data' }],
    })).rejects.toMatchObject({ status: 409, volumeHeld: true })
    expect(calls).toHaveLength(1)
  }, 500)

  it('sets CPU burst only when asked and only on a one-CPU instance', async () => {
    const calls = mockKedgeApi(() => ({ status: 201, body: SANDBOX_RECORD }))
    const { instances, sizes } = kedge(CONFIG)
    expect(sizes!.resolve('sm', { cpuBurst: true }).status).toBe('supported')
    expect(sizes!.resolve('md', { cpuBurst: true }).status).toBe('unsupported')
    await expect(instances.create({ sizeClass: 'md', cpuBurst: true })).rejects.toThrow(/cpuBurst/)
    await instances.create({ sizeClass: 'sm', cpuBurst: true })
    expect(calls[0].body).toMatchObject({ cpus: 1, memory_mb: 2048, cpu_burst: true })
    await instances.create({ cpus: 1 })
    expect(calls[1].body.cpu_burst).toBeUndefined()
    await instances.create({ cpus: 1, cpuBurst: false, scratchMode: 'ephemeral' })
    expect(calls[2].body).toMatchObject({ cpu_burst: false, scratch_mode: 'ephemeral' })
    await expect(instances.create({ cpus: 2, cpuBurst: true })).rejects.toThrow(/cpuBurst/)
    for (const cpuBurst of [true, false]) {
      await expect(instances.create({ snapshotId: 'snap', cpuBurst })).rejects.toThrow(/restores keep.*cpuBurst/)
    }
    expect(calls).toHaveLength(3)
  }, 500)

  it('maps image, snapshotId, volumes, and sizeClass on create', async () => {
    const calls = mockKedgeApi(() => ({ status: 201, body: SANDBOX_RECORD }))
    const provider = kedge(CONFIG)

    await provider.instances.create({ image: 'ubuntu:24.04' })
    expect(calls[0].body.image).toBe('ubuntu:24.04')
    expect(calls[0].body.runtime).toBeUndefined()

    await provider.instances.create({ snapshotId: 'snp1_abc' })
    expect(calls[1].body.snapshot_id).toBe('snp1_abc')
    expect(calls[1].body.runtime).toBeUndefined()

    await provider.instances.create({
      volumes: [{ volume: { id: 'vol1_xyz', name: 'data' }, mountPath: '/mnt/data' }],
    })
    expect(calls[2].body.volumes).toEqual([{ volume_id: 'vol1_xyz', mount_path: '/mnt/data' }])

    await provider.instances.create({ sizeClass: 'lg' })
    expect(calls[3].body.cpus).toBe(4)
    expect(calls[3].body.memory_mb).toBe(8192)
  })

  it('rejects incompatible restore options and unsupported mounts before creating a VM', async () => {
    const calls = mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const { instances } = kedge(CONFIG)
    const snapshotId = 'snp1_abc'
    const mount = { volume: 'vol1_xyz', mountPath: '/mnt/data' }
    await expect(instances.create({ snapshotId, sizeClass: 'lg' })).rejects.toThrow(/snapshot/)
    await expect(instances.create({ snapshotId, cpus: 4 })).rejects.toThrow(/snapshot/)
    await expect(instances.create({ snapshotId, volumes: [mount] })).rejects.toThrow(/volumes/)
    await expect(instances.create({ volumes: [mount, mount] })).rejects.toThrow(/one volume/)
    await expect(instances.create({ volumes: [{ ...mount, readOnly: true }] })).rejects.toThrow(/read-only/)
    expect(calls).toHaveLength(0)
  })

  it('reports no deadline for a sandbox that never expires', async () => {
    mockKedgeApi(() => ({ body: { ...SANDBOX_RECORD, expires_at: undefined } }))
    const sandbox = await kedge(CONFIG).instances.getById(SANDBOX_RECORD.id)
    const info = await sandbox!.getInfo()
    expect(info.timeout).toBe(0)
    expect(info.metadata?.expiresAt).toBeUndefined()
  })

  it('reports the current status and deadline across pause and resume', async () => {
    let record = SANDBOX_RECORD
    mockKedgeApi(({ url }) => {
      if (url.endsWith('/pause')) record = { ...record, status: 'paused' }
      if (url.endsWith('/resume')) record = { ...record, status: 'running' }
      return { body: record }
    })
    const sandbox = await kedge(CONFIG).instances.create()
    await sandbox.pause!()
    expect((await sandbox.getInfo()).status).toBe('stopped')
    await sandbox.resume!()
    record = { ...record, expires_at: '2026-01-01T00:08:00.000Z' }
    expect(await sandbox.getInfo()).toMatchObject({
      status: 'running', metadata: { expiresAt: record.expires_at },
    })
  })

  it('filters snapshots by source before applying the limit', async () => {
    const snap = { id: 'snp1_1', source_sandbox_id: 'sbx_test', status: 'ready', created_at: SANDBOX_RECORD.created_at }
    const calls = mockKedgeApi(({ method }) => {
      if (method === 'POST') return { status: 201, body: snap }
      if (method === 'DELETE') return { status: 204 }
      return { body: [{ ...snap, id: 'other', source_sandbox_id: 'other' }, snap, { ...snap, id: 'second' }] }
    })
    const snapshots = kedge(CONFIG).snapshot!
    const snapshot = await snapshots.create('sbx_test')
    expect(await snapshots.list({ instanceId: 'sbx_test', limit: 1 })).toEqual([snapshot])
    await snapshots.delete(snapshot.id)
    expect(calls.map(c => new URL(c.url).pathname)).toEqual([
      '/api/sandboxes/sbx_test/snapshots', '/api/sandboxes/snapshots', '/api/sandboxes/snapshots/snp1_1',
    ])
  })

  it('manages persistent volumes by ID', async () => {
    const volume = { id: 'vol1_1', name: 'data', size_bytes: 1024 }
    const calls = mockKedgeApi(({ method, url }) => {
      if (method === 'DELETE') return { status: 204 }
      if (method === 'GET' && url.endsWith('/volumes')) return { body: [volume, { ...volume, id: 'vol1_2' }] }
      return { body: volume }
    })
    const volumes = kedge(CONFIG).volume!
    const created = await volumes.create({ name: 'data', sizeBytes: 1024 })
    expect(calls[0].body).toEqual({ name: 'data', size_bytes: 1024 })
    expect(await volumes.get(created.id)).toEqual(created)
    expect(await volumes.list({ limit: 1 })).toEqual([created])
    await volumes.delete(created.id)
    expect(calls[calls.length - 1].url).toMatch(/\/sandboxes\/volumes\/vol1_1$/)
  })

  it('reports a nonzero exit code rather than throwing', async () => {
    mockKedgeApi((call) =>
      call.url.endsWith('/exec')
        ? { body: { stdout: '', stderr: 'not found', exit_code: 127 } }
        : { status: 201, body: SANDBOX_RECORD }
    )
    const provider = kedge(CONFIG)
    const sandbox = await provider.instances.create()

    const result = await sandbox.runCommand('nope')

    expect(result.exitCode).toBe(127)
    expect(result.stderr).toBe('not found')
  })

  it('says which account limit was reached', async () => {
    mockKedgeApi(() => ({ status: 429, body: { error: 'sandbox storage limit reached' } }))
    const provider = kedge(CONFIG)

    await expect(provider.instances.create()).rejects.toThrow(/storage limit reached/)
  })

  it('surfaces an auth failure without echoing the token', async () => {
    mockKedgeApi(() => ({ status: 401, body: { error: 'unauthorized' } }))
    const provider = kedge(CONFIG)

    await expect(provider.instances.create()).rejects.toThrow(/KEDGE_API_KEY/)
    await expect(provider.instances.create()).rejects.not.toThrow(/test-token/)
  })

  it('returns null from getById for an expired or unknown sandbox', async () => {
    mockKedgeApi(() => ({ status: 404, body: { error: 'sandbox not found' } }))
    const provider = kedge(CONFIG)

    await expect(provider.instances.getById('sbx_gone')).resolves.toBeNull()
  })

  it('treats destroy as idempotent', async () => {
    mockKedgeApi(() => ({ status: 404, body: { error: 'sandbox not found' } }))
    const provider = kedge(CONFIG)

    await expect(provider.instances.destroy('sbx_gone')).resolves.toBeUndefined()
  })

  it('lists and reconnects to sandboxes', async () => {
    mockKedgeApi(call => {
      if (call.url.endsWith('/sandboxes')) return { body: [SANDBOX_RECORD] }
      if (call.url.includes('/files?')) return { status: 404 }
      return { body: SANDBOX_RECORD }
    })
    const provider = kedge(CONFIG)
    const [sandbox] = await provider.instances.list()
    expect(sandbox.instanceId).toBe(SANDBOX_RECORD.id)
    expect((await provider.instances.getById(sandbox.instanceId))?.instanceId).toBe(sandbox.instanceId)
  })

  it('keeps the generated provider shared with its instances', async () => {
    mockKedgeApi(() => ({ body: SANDBOX_RECORD }))
    const provider = kedge(CONFIG)
    const instance = await provider.instances.create()
    expect(instance.getProvider()).toBe(provider)
    expect(Reflect.set(provider, 'sizes', provider.sizes)).toBe(false)
    expect(Reflect.set(provider, 'regions', provider.regions)).toBe(false)
  })

  it('selects a preview backend and requests private, rotated and public URLs', async () => {
    const calls = mockKedgeApi(call => {
      if (!call.url.endsWith('/preview')) return { body: SANDBOX_RECORD }
      return { body: { url: call.body.public ? 'https://public.example' : 'https://private.example/?__kedge_preview=abc' } }
    })
    const provider = kedge(CONFIG)
    const sandbox = await provider.instances.create({ ports: [3000], network: false })
    expect(calls[0].body).toMatchObject({ preview: true, network: false })
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://private.example/?__kedge_preview=abc')
    expect(calls[1]).toMatchObject({ url: CONFIG.baseUrl + '/sandboxes/sbx_test/preview', method: 'POST', body: { port: 3000 } })
    expect(await sandbox.getUrl({ port: 3000, newToken: true, protocol: 'wss' })).toBe('wss://private.example/?__kedge_preview=abc')
    expect(calls[2].body.new_token).toBe(true)
    expect(await sandbox.getUrl({ port: 3000, public: true })).toBe('https://public.example')
    await expect(sandbox.getUrl({ port: 0 })).rejects.toThrow(/Port/)
    await expect(sandbox.getUrl({ port: 65536 })).rejects.toThrow(/Port/)
    await expect(sandbox.getUrl({ port: 3000, public: true, newToken: true })).rejects.toThrow(/private/)
    expect(calls).toHaveLength(4)
  })

  it('creates, lists, restores and deletes named snapshots as templates', async () => {
    const snap = { id: 'snp1_test', name: 'ready', source_sandbox_id: 'sbx_test', created_at: SANDBOX_RECORD.created_at }
    const calls = mockKedgeApi(({ method, url }) => {
      if (method === 'GET') return { body: [{ ...snap, name: undefined }, snap] }
      if (method === 'DELETE') return { status: 204 }
      return { body: url.endsWith('/snapshots') ? snap : SANDBOX_RECORD }
    })
    const { template, instances } = kedge(CONFIG)
    const saved = await template.create({ name: 'ready', sandboxId: 'sbx_test' })
    expect(saved).toMatchObject({ id: snap.id, name: 'ready', templateId: snap.id })
    expect(calls[0]).toMatchObject({ url: CONFIG.baseUrl + '/sandboxes/sbx_test/snapshots', body: { name: 'ready' } })
    expect(await template.list({ limit: 1 })).toEqual([saved])
    await instances.create({ templateId: saved.id })
    expect(calls[2].body.snapshot_id).toBe(snap.id)
    expect(calls[2].body.runtime).toBeUndefined()
    await template.delete(saved.id)
    expect(calls[3]).toMatchObject({ method: 'DELETE', url: CONFIG.baseUrl + '/sandboxes/snapshots/snp1_test' })
    await instances.create({ templateId: 'python3' })
    expect(calls[4].body.runtime).toBe('python3')
    await expect(instances.create({ templateId: saved.id, sizeClass: 'lg' })).rejects.toThrow(/source size/)
    await expect(instances.create({ templateId: saved.id, snapshotId: saved.id })).rejects.toThrow(/either/)
    await expect(template.create({ name: ' ', sandboxId: 'sbx_test' })).rejects.toThrow(/name/)
    expect(calls).toHaveLength(5)
  })

  it('requires a token', async () => {
    vi.stubEnv('KEDGE_API_KEY', '')
    vi.stubEnv('KEDGE_TOKEN', '')
    await expect(kedge({}).instances.create()).rejects.toThrow(/Missing Kedge API token/)
  })

  it.skipIf(!process.getBuiltinModule)('multiplexes concurrent sandbox requests over one HTTP/2 session', async ctx => {
    const dir = mkdtempSync(join(tmpdir(), 'kedge-h2-'))
    const key = join(dir, 'key.pem')
    const cert = join(dir, 'cert.pem')
    try {
      const result = spawnSync('openssl', [
        'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
        '-keyout', key, '-out', cert, '-days', '1', '-nodes', '-subj', '/CN=localhost',
        '-addext', 'subjectAltName=IP:127.0.0.1',
      ], { timeout: 400 })
      if ((result.error as NodeJS.ErrnoException)?.code === 'ENOENT') return ctx.skip()
      expect(result.status).toBe(0)

      const server = http2.createSecureServer({ key: readFileSync(key), cert: readFileSync(cert) })
      let sessions = 0
      server.on('session', () => { sessions++ })
      let compressed = 0
      const uploaded: Array<[string, string, string]> = []
      server.on('stream', (stream, headers) => {
        if (headers[':method'] === 'PUT' || headers['content-encoding'] === 'zstd') {
          const parts: Buffer[] = []
          stream.on('data', data => parts.push(Buffer.from(data)))
          stream.on('end', () => {
            let bytes: Buffer = Buffer.concat(parts)
            expect(headers['content-length']).toBe(String(bytes.length))
            if (headers['content-encoding'] === 'zstd') {
              expect(headers[':method']).toBe('POST')
              compressed++
              if (String(headers[':path']).includes('legacy')) {
                stream.respond({ ':status': 405 })
                stream.end()
                return
              }
              const length = new URL(String(headers[':path']), 'https://local').searchParams.get('size')
              bytes = zstd!.zstdDecompressSync!(bytes)
              expect(length).toBe(String(bytes.length))
            }
            uploaded.push([String(headers['content-type']), String(bytes.length), bytes.toString()])
            stream.respond({ ':status': 200 })
            stream.end(JSON.stringify({ bytes: bytes.length }))
          })
          return
        }
        stream.respond({ ':status': 201 })
        stream.end(JSON.stringify({ ...SANDBOX_RECORD, id: `sbx_${stream.id}` }))
      })
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      try {
        const { port } = server.address() as { port: number }
        // Isolate the local certificate from sessions used by the live test suite.
        vi.resetModules()
        for (const key of ['HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY']) {
          vi.stubEnv(key, '')
          vi.stubEnv(key.toLowerCase(), '')
        }
        vi.stubEnv('KEDGE_DISABLE_H2', '')
        vi.stubEnv('KEDGE_IO_THREADS', '')
        vi.stubEnv('KEDGE_PRECONNECT', '0')
        const { kedge } = await import('../index')
        const context = tls.createSecureContext({ ca: readFileSync(cert) })
        vi.spyOn(tls, 'createSecureContext').mockReturnValueOnce(context)
        const provider = kedge({ apiKey: 'local', baseUrl: `https://127.0.0.1:${port}/api` })
        const sandboxes = await Promise.all(Array.from({ length: 4 }, () => provider.instances.create()))
        expect(new Set(sandboxes.map(s => s.instanceId)).size).toBe(4)
        const payloads = ['', 'raw "text" 🌍', 'β'.repeat(50 * 1024), 'z'.repeat(32768)]
        await Promise.all(payloads.map((text, i) => sandboxes[i].filesystem.writeFile(i === 3 ? '/tmp/legacy' : '/tmp/file', text)))
        expect(uploaded).toHaveLength(payloads.length)
        for (const text of payloads) {
          expect(uploaded).toContainEqual(['application/octet-stream', String(Buffer.byteLength(text)), text])
        }
        expect(compressed).toBe(zstd?.zstdDecompressSync ? 2 : 0)
        expect(sessions).toBe(1)
      } finally {
        server.close()
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
