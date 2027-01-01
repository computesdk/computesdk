import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { offbox, offboxMetadata } from '../index'

type Call = { method: string; url: URL; body: any; headers: Record<string, string> }

const API = 'https://api.test'
let calls: Call[]
let routes: Array<(call: Call) => Response | undefined>

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

function ndjson(lines: unknown[]): Response {
  return new Response(lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { status: 200 })
}

const ws = (over: Record<string, unknown> = {}) => ({
  id: 'ws_1',
  name: 'csdk-abc',
  project: 'computesdk',
  status: 'idle',
  desired_state: 'running',
  guest_connected: true,
  created_at: '2026-12-18T00:00:00Z',
  spec: { image: 'img', size: 'standard' },
  ...over,
})

beforeEach(() => {
  calls = []
  routes = []
  vi.stubGlobal('fetch', vi.fn(async (input: URL | string, init: RequestInit = {}) => {
    const url = new URL(String(input))
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>))
    const raw = init.body
    const body = typeof raw === 'string' && headers['Content-Type'] === 'application/json' ? JSON.parse(raw) : raw
    const call = { method: init.method ?? 'GET', url, body, headers }
    calls.push(call)
    for (const route of routes) {
      const answer = route(call)
      if (answer) return answer
    }
    throw new Error(`unrouted ${call.method} ${url.pathname}`)
  }))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

const provider = () => offbox({ apiKey: 'htt_test', apiUrl: API })
const on = (method: string, path: string | RegExp, answer: (call: Call) => Response) =>
  routes.push((call) =>
    call.method === method && (typeof path === 'string' ? call.url.pathname === path : path.test(call.url.pathname)) ? answer(call) : undefined)

async function created() {
  on('POST', '/v1/workspaces', () => json(201, ws({ status: 'pending', guest_connected: false })))
  on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
  return provider().sandbox.create()
}

describe('config', () => {
  it('requires a token', async () => {
    const saved = { a: process.env.OFFBOX_API_KEY, b: process.env.OFFBOX_TOKEN }
    delete process.env.OFFBOX_API_KEY
    delete process.env.OFFBOX_TOKEN
    try {
      await expect(offbox({}).sandbox.create()).rejects.toThrow(/OFFBOX_API_KEY/)
    } finally {
      if (saved.a !== undefined) process.env.OFFBOX_API_KEY = saved.a
      if (saved.b !== undefined) process.env.OFFBOX_TOKEN = saved.b
    }
  })

  it('refuses to send the token in the clear', async () => {
    await expect(offbox({ apiKey: 'htt_x', apiUrl: 'http://example.com' }).sandbox.create()).rejects.toThrow(/not HTTPS/)
  })
})

describe('create', () => {
  it('creates an idle workspace in the project and waits for its guest', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws({ status: 'pending', guest_connected: false })))
    let polls = 0
    on('GET', '/v1/workspaces/ws_1', () => json(200, ++polls < 3 ? ws({ status: 'booting', guest_connected: false }) : ws()))

    const sandbox = await provider().sandbox.create({ envs: { A: '1' } })

    expect(sandbox.instanceId).toBe('ws_1')
    const create = calls[0]
    expect(create.headers.Authorization).toBe('Bearer htt_test')
    expect(create.body.project).toBe('computesdk')
    expect(create.body.name).toMatch(/^csdk-[0-9a-f]{12}$/)
    expect(create.body.spec.agent).toEqual({ kind: 'claude' })
    expect(create.body.spec.agent.prompt).toBeUndefined()
    expect(create.body.spec.env).toEqual({ A: '1' })
    expect(create.body.spec.image).toBeTruthy()
    expect(polls).toBe(3)
  })

  it('maps a standard size class to an exact shape', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws()))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
    await provider().sandbox.create({ sizeClass: 'xl' })
    expect(calls[0].body.spec.resources).toEqual({ cpus: 8, memory_mb: 16384 })
    expect(calls[0].body.spec.size).toBeUndefined()
  })

  it('sends timeout as ttl_seconds, rounded up', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws()))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
    await provider().sandbox.create({ timeout: 240_000 })
    await provider().sandbox.create({ timeout: 1_500 })
    await provider().sandbox.create({})
    const creates = calls.filter((c) => c.method === 'POST')
    expect(creates.map((c) => c.body.spec.ttl_seconds)).toEqual([240, 2, undefined])
  })

  it('asks for no limit when the timeout is longer than Offbox takes', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws()))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
    await provider().sandbox.create({ timeout: 30 * 24 * 3_600_000 })
    await provider().sandbox.create({ timeout: 30 * 24 * 3_600_000 + 1_000 })
    const creates = calls.filter((c) => c.method === 'POST')
    expect(creates.map((c) => c.body.spec.ttl_seconds)).toEqual([2_592_000, undefined])
  })

  it('takes a native size', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws()))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
    await provider().sandbox.create({ size: 'large' })
    expect(calls[0].body.spec.size).toBe('large')
  })

  it('refuses an unknown size and a half shape', async () => {
    await expect(provider().sandbox.create({ size: 'huge' })).rejects.toThrow(/Unknown Offbox size/)
    await expect(provider().sandbox.create({ cpus: 2 })).rejects.toThrow(/both cpus and memoryMb/)
    expect(calls).toHaveLength(0)
  })

  it('starts from a snapshot without naming an image', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws()))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
    await provider().sandbox.create({ snapshotId: 'snap_1' })
    expect(calls[0].body.snapshot).toBe('snap_1')
    expect(calls[0].body.spec.image).toBeUndefined()
  })

  it('destroys a workspace that fails while starting', async () => {
    on('POST', '/v1/workspaces', () => json(201, ws({ status: 'pending' })))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws({ status: 'failed', status_message: 'no room' })))
    on('DELETE', '/v1/workspaces/ws_1', () => json(202, ws({ desired_state: 'destroyed' })))
    await expect(provider().sandbox.create()).rejects.toThrow(/failed: no room/)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(true)
  })

  it('finds the workspace by name when the create answer is lost', async () => {
    on('POST', '/v1/workspaces', () => json(502, { detail: 'bad gateway' }))
    on('GET', /^\/v1\/workspaces\/csdk-/, () => json(200, ws()))
    on('GET', '/v1/workspaces/ws_1', () => json(200, ws()))
    const sandbox = await provider().sandbox.create()
    expect(sandbox.instanceId).toBe('ws_1')
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1)
  })

  it('does not adopt a caller-named workspace when the create answer is lost', async () => {
    on('POST', '/v1/workspaces', () => json(502, { detail: 'bad gateway' }))
    on('GET', '/v1/workspaces/mine', () => json(200, ws({ name: 'mine' })))
    await expect(provider().sandbox.create({ name: 'mine' })).rejects.toThrow(/502/)
    expect(calls.filter((c) => c.method === 'GET' || c.method === 'DELETE')).toHaveLength(0)
  })

  it('does not adopt a workspace of another project when the create answer is lost', async () => {
    on('POST', '/v1/workspaces', () => json(502, { detail: 'bad gateway' }))
    on('GET', /^\/v1\/workspaces\/csdk-/, () => json(200, ws({ project: 'other' })))
    await expect(provider().sandbox.create()).rejects.toThrow(/502/)
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false)
  })

  it('passes a refusal through without retrying', async () => {
    on('POST', '/v1/workspaces', () => json(429, { detail: 'plan limit' }))
    await expect(provider().sandbox.create()).rejects.toThrow(/429: plan limit/)
    expect(calls).toHaveLength(1)
  })
})

describe('commands', () => {
  it('streams output and returns the exit code', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () =>
      ndjson([{ type: 'stdout', data: 'a' }, { type: 'ping' }, { type: 'stderr', data: 'b' }, { type: 'stdout', data: 'c\n' }, { type: 'exit', exit_code: 3, timed_out: false }]))
    const out: string[] = []
    const result = await sandbox.runCommand('x', { onStdout: (s) => out.push(s) })
    expect(result).toMatchObject({ stdout: 'ac\n', stderr: 'b', exitCode: 3 })
    expect(out).toEqual(['a', 'c\n'])
    const exec = calls.find((c) => c.url.pathname.endsWith('/exec'))!
    expect(exec.headers.Accept).toBe('application/x-ndjson')
    expect(exec.body.timeout_ms).toBe(300_000)
  })

  it('changes directory in the shell and sends env as variables', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () => ndjson([{ type: 'exit', exit_code: 0, timed_out: false }]))
    await sandbox.runCommand('pwd', { cwd: '/tmp/a b', env: { X: '1' }, timeout: 5000 })
    const exec = calls.find((c) => c.url.pathname.endsWith('/exec'))!
    expect(exec.body.command).toBe('cd "/tmp/a b" || exit $?\npwd')
    expect(exec.body.env).toEqual({ X: '1' })
    expect(exec.body.timeout_ms).toBe(5000)
    expect(exec.body.cwd).toBeUndefined()
  })

  it('refuses an env name a shell could not export', async () => {
    const sandbox = await created()
    await expect(sandbox.runCommand('true', { env: { 'a;b': '1' } })).rejects.toThrow(/Invalid environment variable name/)
  })

  it('reports a timeout as exit 124', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () => ndjson([{ type: 'stdout', data: 'starting\n' }, { type: 'exit', exit_code: -1, timed_out: true }]))
    const result = await sandbox.runCommand('sleep 60', { timeout: 1000 })
    expect(result.exitCode).toBe(124)
    expect(result.stderr).toMatch(/timed out after 1000ms/)
  })

  it('caps the timeout at an hour', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () => ndjson([{ type: 'exit', exit_code: 0, timed_out: false }]))
    await sandbox.runCommand('true', { timeout: 10 * 3_600_000 })
    expect(calls.find((c) => c.url.pathname.endsWith('/exec'))!.body.timeout_ms).toBe(3_600_000)
  })

  it('fails when the command was lost', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () => ndjson([{ type: 'error', status: 503, detail: 'connection lost' }]))
    await expect(sandbox.runCommand('true')).rejects.toThrow(/lost the command: connection lost/)
  })

  it('fails when the stream ends without an exit', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () => ndjson([{ type: 'stdout', data: 'x' }]))
    await expect(sandbox.runCommand('true')).rejects.toThrow(/ended before its exit/)
  })

  it('runs a background command detached', async () => {
    const sandbox = await created()
    on('POST', '/v1/workspaces/ws_1/exec', () => ndjson([{ type: 'exit', exit_code: 0, timed_out: false }]))
    await sandbox.runCommand('sleep 5', { background: true })
    expect(calls.find((c) => c.url.pathname.endsWith('/exec'))!.body.command).toMatch(/^setsid nohup sh -c "sleep 5" .*&$/)
  })
})

describe('files', () => {
  it('reads and writes through the files endpoint', async () => {
    const sandbox = await created()
    on('PUT', '/v1/workspaces/ws_1/files', () => new Response(null, { status: 204 }))
    on('GET', '/v1/workspaces/ws_1/files', () => new Response('hello', { status: 200 }))
    await sandbox.filesystem.writeFile('/tmp/x y.txt', 'hello')
    expect(await sandbox.filesystem.readFile('/tmp/x y.txt')).toBe('hello')
    const put = calls.find((c) => c.method === 'PUT')!
    expect(put.url.searchParams.get('path')).toBe('/tmp/x y.txt')
    expect(put.body).toBe('hello')
  })

  it('fails to read a missing file', async () => {
    const sandbox = await created()
    on('GET', '/v1/workspaces/ws_1/files', () => json(404, { detail: 'no such file' }))
    await expect(sandbox.filesystem.readFile('/nope')).rejects.toThrow(/404/)
  })
})

describe('lifecycle', () => {
  it('pauses by sleeping and resumes by starting', async () => {
    const sandbox = await created()
    let state = 'idle'
    routes.unshift((c) => (c.method === 'GET' && c.url.pathname === '/v1/workspaces/ws_1' ? json(200, ws({ status: state, guest_connected: state === 'idle' })) : undefined))
    on('POST', '/v1/workspaces/ws_1/sleep', () => ((state = 'asleep'), json(202, ws())))
    on('POST', '/v1/workspaces/ws_1/start', () => ((state = 'idle'), json(202, ws())))
    await sandbox.pause!()
    expect(state).toBe('asleep')
    await sandbox.resume!()
    expect(state).toBe('idle')
  })

  it('returns null for a destroyed workspace', async () => {
    on('GET', '/v1/workspaces/ws_9', () => json(200, ws({ id: 'ws_9', status: 'destroyed', desired_state: 'destroyed' })))
    expect(await provider().sandbox.getById('ws_9')).toBeNull()
  })

  it('lists only the project, without destroyed workspaces, workbenches or runners', async () => {
    on('GET', '/v1/workspaces', () => json(200, { workspaces: [ws(), ws({ id: 'ws_2', status: 'destroying' }), ws({ id: 'ws_3', kind: 'workbench' }), ws({ id: 'ws_4', kind: 'runner' })] }))
    const list = await provider().sandbox.list()
    expect(list.map((s) => s.instanceId)).toEqual(['ws_1'])
    expect(calls[0].url.searchParams.get('project')).toBe('computesdk')
  })

  it('destroys, and a missing workspace is already destroyed', async () => {
    on('DELETE', '/v1/workspaces/ws_1', () => json(404, { detail: 'not found' }))
    await expect(provider().sandbox.destroy('ws_1')).resolves.toBeUndefined()
  })
})

describe('urls', () => {
  it('makes one share link per port and reuses it', async () => {
    const sandbox = await created()
    let n = 0
    on('POST', '/v1/workspaces/ws_1/ports/3000/shares', () => json(201, { url: `https://3000--csdk-abc.offboxpreview.app/?ht_share=s${++n}` }))
    const first = await sandbox.getUrl({ port: 3000 })
    expect(await sandbox.getUrl({ port: 3000 })).toBe(first)
    expect(await sandbox.getUrl({ port: 3000, protocol: 'wss' })).toMatch(/^wss:\/\/3000--csdk-abc/)
    expect(await sandbox.getUrl({ port: 3000, newToken: true })).toMatch(/s2$/)
    expect(n).toBe(2)
  })
})

describe('snapshots', () => {
  it('takes, waits for and deletes a snapshot', async () => {
    const snap = { id: 'snap_1', name: 'snap_1', workspace_id: 'ws_1', image: 'img', resources: { cpus: 2, memory_mb: 8192, disk_gb: 40 }, created_at: '2026-12-18T00:00:00Z' }
    on('POST', '/v1/workspaces/ws_1/snapshots', () => json(202, { ...snap, state: 'pending' }))
    let reads = 0
    on('GET', '/v1/snapshots/snap_1', () => json(200, { ...snap, state: ++reads > 1 ? 'ready' : 'pending' }))
    on('DELETE', '/v1/snapshots/snap_1', () => json(202, { ...snap, state: 'deleting' }))
    const p = provider()
    const taken = await p.snapshot!.create('ws_1')
    expect(taken.id).toBe('snap_1')
    await p.snapshot!.waitUntilReady!('snap_1', { timeoutMs: 10_000 })
    await p.snapshot!.delete('snap_1')
    expect(reads).toBe(2)
  })

  it('fails a snapshot the copy failed', async () => {
    on('POST', '/v1/workspaces/ws_1/snapshots', () => json(201, { id: 's', name: 's', workspace_id: 'ws_1', image: 'i', resources: {}, created_at: '2026-12-18T00:00:00Z', state: 'failed', message: 'disk' }))
    await expect(provider().snapshot!.create('ws_1')).rejects.toThrow(/failed: disk/)
  })
})

describe('declarations', () => {
  it('declares an unbounded lifetime, an hour per command and pause with memory', () => {
    const meta = offboxMetadata()
    expect(meta.sandbox.lifetime).toMatchObject({ unbounded: true })
    expect(meta.sandbox.commandLimit).toEqual({ maxMs: 3_600_000, defaultMs: 300_000 })
    expect(meta.sandbox.pause).toEqual({ memory: true })
    const p = provider()
    expect(p.sandbox.pause).toEqual({ memory: true })
    expect(p.snapshot?.capabilities).toMatchObject({ scope: 'rootfs', memory: false, fork: true, readiness: 'eventual' })
    expect(meta.snapshot?.capabilities).toEqual(p.snapshot?.capabilities)
  })

  it('sizes every class up to 16 vCPUs exactly', () => {
    const sizes = offboxMetadata().sizes
    expect(sizes.resolve('xl')).toMatchObject({ status: 'supported', resolved: { vcpus: 8, memoryMiB: 16384 } })
    expect(sizes.resolve('xs')).toMatchObject({ status: 'supported' })
    expect(sizes.resolve('3xl')).toMatchObject({ status: 'unsupported' })
  })
})
