/**
 * Request mapping against a local HTTP server: no API key is used and no sandbox boots.
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { lithosbox } from '../index'

interface Call { method: string; url: string; body?: any; auth?: string }

let calls: Call[]
let responder: (c: Call) => { status: number; body?: unknown; headers?: Record<string, string> }
let server: http.Server
let baseUrl: string

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const c: Call = { method: req.method ?? 'GET', url: baseUrl + req.url, body: raw ? JSON.parse(raw) : undefined, auth: req.headers.authorization }
    calls.push(c)
    const r = responder(c)
    res.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) })
    res.end(r.body === undefined ? '' : JSON.stringify(r.body))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(async () => { await new Promise((resolve) => server.close(resolve)) })
beforeEach(() => { calls = [] })

const vm = (over: Record<string, unknown> = {}) => ({ vm_id: 'vm-1', state: 'running', image: 'lithos/base', cpus: 2, memory_mb: 1024, created_unix_ns: 1e18, ...over })
const provider = () => lithosbox({ apiKey: 'test-key', apiUrl: baseUrl })

describe('create', () => {
  it('boots the default sandbox with a client-chosen id and bearer auth', async () => {
    responder = () => ({ status: 201, body: vm() })
    const sb = await provider().sandbox.create()
    expect(sb.sandboxId).toBe('vm-1')
    expect(calls).toHaveLength(1)
    expect(calls[0].method).toBe('POST')
    expect(calls[0].url).toBe(baseUrl + '/vms')
    expect(Object.keys(calls[0].body)).toEqual(['vm_id'])
    expect(calls[0].auth).toBe('Bearer test-key')
  })

  it('maps image, shape and lifetime', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ image: 'node:22', cpus: 8, memoryMiB: 16384, timeout: 900_000 } as any)
    expect(calls[0].body).toMatchObject({ image: 'node:22', cpus: 8, memory_mb: 16384, timeout_s: 900 })
  })

  it('declares an unbounded lifetime with no default', () => {
    expect(provider().sandbox.lifetime).toEqual({ unbounded: true, extendable: false })
  })

  it('rounds a sub-second lifetime up to whole seconds', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ timeout: 1_500 })
    expect(calls[0].body.timeout_s).toBe(2)
  })

  it('sends a 72 h lifetime as timeout_s', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ timeout: 72 * 3_600_000 })
    expect(calls[0].body.timeout_s).toBe(259_200)
  })

  it('uses config.timeout when the create passes none', async () => {
    responder = () => ({ status: 201, body: vm() })
    await lithosbox({ apiKey: 'test-key', apiUrl: baseUrl, timeout: 600_000 }).sandbox.create()
    expect(calls[0].body.timeout_s).toBe(600)
  })

  it('sends no lifetime past the 100-year timeout_s ceiling', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ timeout: 3_153_600_000_001 })
    expect(calls[0].body).not.toHaveProperty('timeout_s')
  })

  it('pauses by sleeping and resumes with /resume', async () => {
    responder = (c) => ({ status: c.method === 'POST' && c.url.endsWith('/vms') ? 201 : 200, body: c.url.endsWith('/sleep') ? { slept: true } : vm() })
    const sb = await provider().sandbox.create()
    await sb.pause!()
    await sb.resume!()
    expect(calls.slice(1).map((c) => `${c.method} ${c.url.slice(baseUrl.length)}`)).toEqual(['POST /vms/vm-1/sleep', 'POST /vms/vm-1/resume'])
  })

  it('maps a standard size class to its exact shape', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ sizeClass: 'lg' })
    expect(calls[0].body).toMatchObject({ cpus: 4, memory_mb: 8192 })
  })

  it('sends a size class above 4 vCPU / 8192 MiB to the API', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ sizeClass: 'xl' })
    expect(calls[0].body).toMatchObject({ cpus: 8, memory_mb: 16384 })
  })

  it('surfaces the API refusal of a shape above the account limit', async () => {
    responder = () => ({ status: 400, body: { error: 'cpus 16 is above the maximum of 8 for this account' } })
    await expect(provider().sandbox.create({ sizeClass: '2xl' })).rejects.toThrow()
    expect(calls[0].body).toMatchObject({ cpus: 16 })
  })

  it('waits for a first-time image build, then retries with the same id', async () => {
    let posts = 0
    responder = (c) => {
      if (c.method === 'POST') {
        posts++
        return posts === 1
          ? { status: 503, body: { error: 'template building', template_id: 'tpl-1' } }
          : { status: 201, body: vm() }
      }
      return { status: 200, body: { status: 'ready' } }
    }
    await provider().sandbox.create({ image: 'node:22' })
    const postsMade = calls.filter(c => c.method === 'POST')
    expect(postsMade).toHaveLength(2)
    expect(postsMade[0].body.vm_id).toBe(postsMade[1].body.vm_id)
    expect(calls.some(c => c.url.endsWith('/templates/tpl-1'))).toBe(true)
  })

  it('retries a placement-capacity 503', async () => {
    let posts = 0
    responder = () => (++posts === 1
      ? { status: 503, body: { error: 'capacity', kind: 'placement' }, headers: { 'retry-after': '0' } }
      : { status: 201, body: vm() })
    await provider().sandbox.create()
    expect(posts).toBe(2)
  })

  it('gives up on the first capacity answer with capacityRetryMs: 0', async () => {
    responder = () => ({ status: 503, body: { error: 'capacity', kind: 'placement' }, headers: { 'retry-after': '0' } })
    await expect(lithosbox({ apiKey: 'test-key', apiUrl: baseUrl, capacityRetryMs: 0 }).sandbox.create())
      .rejects.toMatchObject({ name: 'LithosBoxApiError', status: 503, json: { error: 'capacity' } })
    expect(calls.filter(c => c.method === 'POST')).toHaveLength(1)
  })

  it('never waits past capacityRetryMs for a long Retry-After', async () => {
    responder = () => ({ status: 503, body: { error: 'capacity', kind: 'placement' }, headers: { 'retry-after': '30' } })
    const started = Date.now()
    await expect(lithosbox({ apiKey: 'test-key', apiUrl: baseUrl, capacityRetryMs: 200 }).sandbox.create())
      .rejects.toMatchObject({ status: 503 })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('surfaces a cap refusal instead of retrying it', async () => {
    responder = () => ({ status: 429, body: { error: 'sandbox limit reached' } })
    await expect(provider().sandbox.create()).rejects.toThrow(/429/)
    expect(calls).toHaveLength(1)
  })
})

describe('runCommand', () => {
  it('runs a short command through one synchronous exec', async () => {
    responder = (c) => c.url.endsWith('/vms') ? { status: 201, body: vm() } : { status: 200, body: { stdout: 'v22.0.0\n', stderr: '', exit_code: 0 } }
    const sb = await provider().sandbox.create()
    const r = await sb.runCommand('node -v')
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toBe('v22.0.0\n')
    const exec = calls[1]
    expect(exec.url).toBe(baseUrl + '/vms/vm-1/exec')
    expect(exec.body).toEqual({ args: ['sh', '-c', 'node -v'] })
  })

  it('streams a command whose timeout exceeds the synchronous budget', async () => {
    const b64 = (s: string) => Buffer.from(s).toString('base64')
    let reads = 0
    responder = (c) => {
      if (c.url.endsWith('/vms')) return { status: 201, body: vm() }
      if (c.body.stream) return { status: 200, body: { exec_id: 'ex-1', next_seq: 0 } }
      reads++
      return reads === 1
        ? { status: 200, body: { next_seq: 2, chunks: [{ seq: 0, fd: 'stdout', data_b64: b64('a') }, { seq: 1, fd: 'stderr', data_b64: b64('e') }] } }
        : { status: 200, body: { next_seq: 3, chunks: [{ seq: 2, fd: 'stdout', data_b64: b64('b') }], exit: { exit_code: 3, reason: 'exited' } } }
    }
    const sb = await provider().sandbox.create()
    const r = await sb.runCommand('make', { timeout: 600_000 })
    expect(calls[1].body).toMatchObject({ stream: true, timeout_s: 600 })
    expect(calls[2].body).toEqual({ exec_id: 'ex-1', from_seq: 0 })
    expect(calls[3].body).toEqual({ exec_id: 'ex-1', from_seq: 2 })
    expect(r).toMatchObject({ stdout: 'ab', stderr: 'e', exitCode: 3 })
  })

  it('streams a short timeout so the API enforces it', async () => {
    responder = (c) => {
      if (c.url.endsWith('/vms')) return { status: 201, body: vm() }
      if (c.body.stream) return { status: 200, body: { exec_id: 'ex-1', next_seq: 0 } }
      return { status: 200, body: { next_seq: 0, chunks: [], exit: { reason: 'timeout' } } }
    }
    const sb = await provider().sandbox.create()
    const r = await sb.runCommand('sleep 10', { timeout: 2_000 })
    expect(calls[1].body).toMatchObject({ stream: true, timeout_s: 2 })
    expect(r.exitCode).toBe(124)
  })

  it('reads a zero timeout as none and runs it synchronously', async () => {
    responder = (c) => c.url.endsWith('/vms') ? { status: 201, body: vm() } : { status: 200, body: { stdout: '', exit_code: 0 } }
    const sb = await provider().sandbox.create()
    await sb.runCommand('true', { timeout: 0 })
    expect(calls[1].body).toEqual({ args: ['sh', '-c', 'true'] })
  })

  it('applies env and cwd inside the shell script', async () => {
    responder = (c) => c.url.endsWith('/vms') ? { status: 201, body: vm() } : { status: 200, body: { stdout: '', exit_code: 0 } }
    const sb = await provider().sandbox.create()
    await sb.runCommand('pwd', { cwd: '/tmp', env: { FOO: 'a b' } })
    expect(calls[1].body.args[2]).toBe('export FOO="a b"\ncd "/tmp" || exit $?\npwd')
  })

  it('rejects an env name that could inject a command', async () => {
    responder = () => ({ status: 201, body: vm() })
    const sb = await provider().sandbox.create()
    await expect(sb.runCommand('true', { env: { 'x;rm -rf /': '1' } })).rejects.toThrow(/Invalid environment variable name/)
  })
})

describe('filesystem', () => {
  it('lists only a directory, so a regular file is not read as one', async () => {
    responder = (c) => c.url.endsWith('/vms') ? { status: 201, body: vm() } : { status: 200, body: { stdout: '', stderr: '', exit_code: 1 } }
    const sb = await provider().sandbox.create()
    await expect(sb.filesystem.readdir('/etc/hosts')).rejects.toThrow(/Cannot read directory/)
    expect(calls[1].body.args[2]).toBe('test -d "/etc/hosts" && ls -la -- "/etc/hosts/"')
  })
})

describe('lifecycle', () => {
  it('treats a 404 on destroy as already gone', async () => {
    responder = (c) => c.method === 'DELETE' ? { status: 404, body: { error: 'not found' } } : { status: 201, body: vm() }
    const sb = await provider().sandbox.create()
    await expect(sb.destroy()).resolves.toBeUndefined()
    expect(calls[1]).toMatchObject({ method: 'DELETE', url: baseUrl + '/vms/vm-1' })
  })

  it('returns null from getById for an unknown id', async () => {
    responder = () => ({ status: 404, body: { error: 'not found' } })
    expect(await provider().sandbox.getById('nope')).toBeNull()
  })
})

describe('volumes', () => {
  const vol = (over: Record<string, unknown> = {}) => ({ id: 'v-1', name: 'data', size_gb: 16, state: 'available', ...over })

  it('creates a volume by name and size in GiB', async () => {
    responder = () => ({ status: 201, body: vol() })
    const v = await provider().volume!.create({ name: 'data', sizeBytes: 5 * 1024 ** 3 })
    expect(calls[0]).toMatchObject({ method: 'POST', url: baseUrl + '/volumes', body: { name: 'data', size_gb: 5 } })
    expect(v).toMatchObject({ id: 'v-1', name: 'data' })
  })

  it('mounts volumes at create as [{volume, mount_path}]', async () => {
    responder = () => ({ status: 201, body: vm() })
    await provider().sandbox.create({ volumes: [{ volume: { id: 'v-1', name: 'data' }, mountPath: '/mnt/data' }, { volume: 'logs', mountPath: '/mnt/logs' }] } as any)
    expect(calls[0].body.volumes).toEqual([{ volume: 'v-1', mount_path: '/mnt/data' }, { volume: 'logs', mount_path: '/mnt/logs' }])
  })

  it('refuses read-only mounts', async () => {
    responder = () => ({ status: 201, body: vm() })
    await expect(provider().sandbox.create({ volumes: [{ volume: 'v-1', mountPath: '/mnt/data', readOnly: true }] } as any)).rejects.toThrow(/read-write/)
    expect(calls).toHaveLength(0)
  })

  it('get returns null on 404', async () => {
    responder = () => ({ status: 404, body: { error: 'volume not found' } })
    expect(await provider().volume!.get('nope')).toBeNull()
  })

  it('delete retries while the volume is still in use, and treats 404 as done', async () => {
    let n = 0
    responder = () => (++n === 1 ? { status: 409, body: { error: 'volume data is in use by sandbox vm-1' } } : { status: 404, body: { error: 'volume not found' } })
    await provider().volume!.delete('v-1')
    expect(calls.map(c => c.method)).toEqual(['DELETE', 'DELETE'])
  })
})
