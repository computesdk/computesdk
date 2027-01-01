import crypto from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { uno } from '../index'

const api = 'https://api.test'
const node = 'https://node.test/direct/v1'
const MiB = 1024 * 1024
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

interface Request {
  method: string
  url: string
  path: string
  headers: Headers
  body: Buffer
}

async function bytesOf(body: unknown): Promise<Buffer> {
  if (body === undefined || body === null) return Buffer.alloc(0)
  if (typeof body === 'string') return Buffer.from(body)
  if (body instanceof Uint8Array) return Buffer.from(body)
  const parts: Uint8Array[] = []
  for await (const p of body as AsyncIterable<Uint8Array>) parts.push(p)
  return Buffer.concat(parts)
}

/** An API and a machine's server holding files in memory. `on` may answer a request first, `change` an answer. */
function world(on: (r: Request, init: RequestInit) => Response | Promise<Response> | undefined | void = () => {}, change = (_: Request, res: Response) => res) {
  const files = new Map<string, Buffer>()
  const transfers = new Map<string, { op: string; path: string; data: Buffer; got: number }>()
  const requests: Request[] = []
  let grants = 0
  const serve = (r: Request): Response => {
    const u = new URL(r.url)
    const file = u.searchParams.get('path') ?? ''
    if (u.pathname === '/api/v1/boxes') {
      return json(201, { id: 42, name: 'b', status: 'running', provision_state: 'ready', vcpu: 2, ram_mb: 2048, disk_gb: 10, created_at: '2026-11-13T00:00:00Z' })
    }
    if (r.url === `${api}/api/v1/boxes/42/direct`) {
      return json(200, { url: `${node}/run`, token: `t${++grants}`, expires_at: new Date(Date.now() + 15 * 60_000).toISOString() })
    }
    if (u.pathname === '/api/v1/boxes/42/files') {
      if (r.method === 'PUT') {
        files.set(file, u.searchParams.has('append') ? Buffer.concat([files.get(file)!, r.body]) : r.body)
        return json(200, { size: r.body.length })
      }
      const data = files.get(file)
      return data ? new Response(new Uint8Array(data), { headers: { 'content-type': 'application/octet-stream', 'x-uno-file-size': String(data.length) } }) : json(404, { error: 'FILE_NOT_FOUND' })
    }
    if (r.method === 'DELETE' && u.pathname === '/api/v1/boxes/42') return json(200, {})
    if (u.pathname.endsWith('/run')) {
      const cmd = JSON.parse(r.body.toString()).cmd as string
      const mv = /^mv -f "(.*)" "(.*)"$/.exec(cmd)
      if (mv) files.set(mv[2], files.get(mv[1])!), files.delete(mv[1])
      const rm = /^rm -rf "(.*)"$/.exec(cmd)
      if (rm) files.delete(rm[1])
      return json(200, { status: 'finished', exit_code: 0, stdout: '', stderr: '' })
    }
    if (u.pathname === '/direct/v1/health') return json(200, { ok: true })
    if (!/^Bearer t\d+$/.test(r.headers.get('authorization') ?? '')) return json(401, { error: 'INVALID_TOKEN' })
    if (u.pathname === '/direct/v1/files') {
      if (r.method === 'PUT') return files.set(file, r.body), json(200, { size: r.body.length })
      const data = files.get(file)
      if (!data) return json(404, { error: 'FILE_NOT_FOUND' })
      return data.length > Number(u.searchParams.get('max_bytes')) ? json(413, { error: 'FILE_TOO_LARGE' }) : new Response(new Uint8Array(data))
    }
    if (u.pathname === '/direct/v1/files/open') {
      const o = JSON.parse(r.body.toString())
      const data = o.op === 'read' ? files.get(o.path) : Buffer.alloc(o.size)
      if (!data) return json(404, { error: 'FILE_NOT_FOUND' })
      const id = `x${transfers.size}`
      transfers.set(id, { op: o.op, path: o.path, data, got: 0 })
      return json(200, { id, size: data.length, part_max: 32 * MiB, parallel: 6 })
    }
    const [id, a, b] = u.pathname.replace('/direct/v1/files/t/', '').split('/')
    const t = transfers.get(id)
    if (!t) return json(404, { error: 'TRANSFER_NOT_FOUND' })
    if (a === 'commit') {
      if (t.op === 'read') return json(200, {})
      if (t.got !== t.data.length) return json(409, { error: 'TRANSFER_INCOMPLETE' })
      files.set(t.path, t.data)
      return json(200, { size: t.data.length })
    }
    if (r.method === 'DELETE') return transfers.delete(id), json(200, { aborted: true })
    if (r.method === 'PUT') {
      const part = r.headers.get('content-encoding') === 'gzip' ? gunzipSync(r.body) : r.body
      if (r.headers.has('x-uno-part-size') && Number(r.headers.get('x-uno-part-size')) !== part.length) return json(502, { error: 'TRANSFER_INCOMPLETE' })
      part.copy(t.data, Number(a))
      t.got += part.length
      return json(200, { size: part.length })
    }
    return new Response(new Uint8Array(t.data.subarray(Number(a), Number(a) + Number(b))))
  }
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const r: Request = { method: init.method!, url, path: url.replace(api, 'api:').replace(node, 'node:'), headers: new Headers(init.headers), body: await bytesOf(init.body) }
    requests.push(r)
    return (await on(r, init)) ?? change(r, serve(r))
  })
  const count = (re: RegExp) => requests.filter(r => re.test(`${r.method} ${r.path}`)).length
  return { files, requests, count, sandbox: () => uno({ apiKey: 'secret', baseUrl: api }).instances.create() }
}

/** What `fetch` throws when the server closes the connection under a request. */
const lost = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })

/** The clock moves 10 ms and stops: whatever waits longer never ends and fails the test. Real work may take its time. */
async function withClockStopped(job: Promise<unknown>) {
  let done = false
  job.then(() => (done = true), () => (done = true))
  for (let ms = 0; !done; ms++) {
    await vi.advanceTimersByTimeAsync(ms < 10 ? 1 : 0)
    await new Promise(resolve => setImmediate(resolve))
  }
  await job
}

const text = (bytes: number) => crypto.randomBytes(Math.ceil((bytes * 3) / 4)).toString('base64').slice(0, bytes)

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('files straight to the machine’s server', () => {
  it('writes and reads a large file in compressed parallel parts', async () => {
    const w = world()
    const sandbox = await w.sandbox()
    const content = text(9 * MiB + 7)
    await sandbox.filesystem.writeFile('d/big', content)
    expect(w.files.get('d/big')!.equals(Buffer.from(content))).toBe(true)
    const parts = w.requests.filter(r => /^node:\/files\/t\/x0\/\d+$/.test(r.path))
    expect(parts).toHaveLength(6)
    expect(parts.reduce((n, p) => n + p.body.length, 0)).toBeLessThan(content.length * 0.8)
    expect((await sandbox.filesystem.readFile('d/big')) === content).toBe(true)
    // Its size is known from the write: straight to parts, nothing through the API.
    expect(w.count(/^GET node:\/files\/t\/x1\//)).toBe(6)
    expect(w.count(/api:.*\/files\?/)).toBe(0)
    // The API key never leaves for the machine's server.
    expect(w.requests.filter(r => r.path.startsWith('node:')).every(r => !r.headers.get('authorization')!.includes('secret'))).toBe(true)
  })

  it('does not ask for a channel until a file is worth it', async () => {
    const w = world()
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('small', 'hello')
    expect(await sandbox.filesystem.readFile('small')).toBe('hello')
    await sandbox.filesystem.remove('small')
    expect(w.count(/\/direct$/)).toBe(0)
  })

  it('uses an open channel for small files and deletes too', async () => {
    const w = world()
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('big', text(8 * MiB))
    const before = w.requests.length
    await sandbox.filesystem.writeFile('small', 'hello')
    expect(await sandbox.filesystem.readFile('small')).toBe('hello')
    await sandbox.filesystem.remove('small')
    expect(w.requests.slice(before).map(r => `${r.method} ${r.path}`)).toEqual([
      'PUT node:/files?path=small',
      `GET node:/files?path=small&max_bytes=${MiB}`,
      'POST node:/run',
    ])
    expect(w.files.has('small')).toBe(false)
    await expect(sandbox.filesystem.readFile('small')).rejects.toThrow(/Cannot read small: no such file/)
  })

  it('switches to parts when the API announces a large file', async () => {
    const w = world()
    const sandbox = await w.sandbox()
    const content = text(9 * MiB)
    w.files.set('/data/made-there', Buffer.from(content))
    expect((await sandbox.filesystem.readFile('/data/made-there')) === content).toBe(true)
    expect(w.count(/^GET node:\/files\/t\//)).toBe(6)
  })

  it('repeats a part that broke, and goes through the API when parts keep breaking', async () => {
    let broken = 1
    const w = world(r => {
      if (r.method === 'PUT' && /\/t\/x\d+\/0$/.test(r.path) && broken-- > 0) return json(502, { error: 'exec channel' })
    })
    const sandbox = await w.sandbox()
    const a = text(8 * MiB)
    await sandbox.filesystem.writeFile('a', a)
    expect(w.count(/^PUT node:\/files\/t\//)).toBe(7)
    expect(w.files.get('a')!.toString() === a).toBe(true)

    broken = Infinity
    const b = text(8 * MiB)
    await sandbox.filesystem.writeFile('a', b)
    expect(w.count(/^PUT api:.*\/files\?/)).toBe(1)
    expect(w.files.get('a')!.toString() === b).toBe(true)
    // The channel rests for a while after that.
    const before = w.requests.length
    await sandbox.filesystem.writeFile('c', 'x')
    expect(w.requests[before].path).toMatch(/^api:/)
  })

  it('never returns a short file', async () => {
    const w = world(r => {
      if (r.method === 'GET' && /\/t\/x\d+\/0\//.test(r.path)) return new Response(new Uint8Array(gzipSync('short')))
    })
    const sandbox = await w.sandbox()
    const content = text(8 * MiB)
    await sandbox.filesystem.writeFile('a', content)
    expect((await sandbox.filesystem.readFile('a')) === content).toBe(true)
    expect(w.count(/^GET api:.*\/files\?/)).toBe(1)
  })

  it('takes a new token when the server refuses the old one, and wakes a sleeping machine through the API', async () => {
    let refuse = ''
    const w = world(r => {
      if (refuse && r.path.startsWith('node:')) return json(refuse === 'NOT_RUNNING' ? 409 : 401, { error: refuse })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('big', text(8 * MiB))
    refuse = 'NOT_RUNNING'
    await sandbox.filesystem.writeFile('a', '1')
    refuse = ''
    await sandbox.filesystem.writeFile('a', '2')
    expect(w.requests.slice(-3).map(r => r.path)).toEqual(['node:/files?path=a', 'api:/api/v1/boxes/42/files?path=a', 'node:/files?path=a'])
    refuse = 'TOKEN_EXPIRED'
    await sandbox.filesystem.writeFile('a', '3')
    refuse = ''
    await sandbox.filesystem.writeFile('big', text(8 * MiB))
    expect(w.count(/\/direct$/)).toBe(2)
    expect(w.requests.at(-1)!.headers.get('authorization')).toBe('Bearer t2')
  })

  it('replaces a token that runs out in the middle of a transfer', async () => {
    let expired = false
    const w = world(r => {
      if (expired && r.headers.get('authorization') === 'Bearer t1' && r.path.startsWith('node:')) return json(401, { error: 'TOKEN_EXPIRED' })
      if (r.path === 'node:/files/open') expired = true
    })
    const sandbox = await w.sandbox()
    const content = text(8 * MiB)
    // `open` itself still went through with the first token.
    await sandbox.filesystem.writeFile('a', content)
    expect(w.files.get('a')!.toString() === content).toBe(true)
    expect(w.count(/\/direct$/)).toBe(2)
    expect(w.count(/^POST node:\/files\/open/)).toBe(1)
    expect(w.count(/api:.*\/files\?/)).toBe(0)
  })

  it('waits when the server says "too often", and keeps the channel', async () => {
    let limited = 2
    const w = world(r => {
      if (/^node:\/files\/t\/x0\/0$/.test(r.path) && limited-- > 0) return json(429, { error: 'RATE_LIMITED' })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('a', text(8 * MiB))
    limited = 0
    await sandbox.filesystem.writeFile('b', 'x')
    expect(w.count(/api:.*\/files\?/)).toBe(0)
  })

  it.each([
    ['a small file', 'x'.repeat(1000), /^PUT node:\/files\?/],
    ['a part', text(8 * MiB), /^PUT node:\/files\/t\/x1\/0$/],
    ['the whole of a large file', text(8 * MiB), /^POST node:\/files\/t\/x1\/commit$/],
  ])('writes through the API when the server stored less than was sent: %s', async (_, content, which) => {
    let short = false
    const w = world(undefined, (r, res) => (short && which.test(`${r.method} ${r.path}`) ? json(200, { size: 7 }) : res))
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    short = true
    await sandbox.filesystem.writeFile('a', content)
    expect(w.count(which)).toBeGreaterThan(0)
    expect(w.count(/^PUT api:/)).toBeGreaterThan(0)
    expect(w.files.get('a')!.toString() === content).toBe(true)
  })

  it('writes through the API when the server opened a transfer of another size', async () => {
    const w = world(r => {
      if (r.path === 'node:/files/open') return json(200, { id: 'x0', size: 7, part_max: 32 * MiB, parallel: 6 })
    })
    const sandbox = await w.sandbox()
    const content = text(8 * MiB)
    await sandbox.filesystem.writeFile('a', content)
    expect(w.count(/^PUT node:/)).toBe(0)
    expect(w.files.get('a')!.toString() === content).toBe(true)
  })

  it.each(['PUT', 'GET'])('tries a small file once more when its connection is lost: %s', async method => {
    let lose = 0
    const w = world(r => {
      if (lose > 0 && r.method === method && r.path.startsWith('node:/files?')) return lose--, Promise.reject(lost())
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    lose = 1
    await sandbox.filesystem.writeFile('a', 'x')
    expect(await sandbox.filesystem.readFile('a')).toBe('x')
    expect(w.count(/ api:.*\/files\?/)).toBe(0)
  })

  it('comes back to the channel soon after one failure, and rests longer after another', async () => {
    let broken = false
    const w = world(r => {
      if (broken && r.path.startsWith('node:/files')) return Promise.reject(lost())
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    const now = vi.spyOn(Date, 'now')
    const start = performance.timeOrigin + performance.now()
    const at = async (seconds: number) => {
      now.mockReturnValue(start + seconds * 1000)
      await sandbox.filesystem.writeFile('a', 'x') // asks for the token in the background
      for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve))
      const before = w.count(/^PUT node:\/files\?/)
      await sandbox.filesystem.writeFile('a', 'x')
      return w.count(/^PUT node:\/files\?/) > before
    }
    try {
      broken = true
      await at(1)
      broken = false
      expect(await at(3)).toBe(false)
      broken = true
      expect(await at(7)).toBe(true) // fails again
      broken = false
      expect(await at(20)).toBe(false)
      expect(await at(70)).toBe(true)
    } finally {
      now.mockRestore()
    }
  })

  it('does not send a file twice when the server stored less than was sent', async () => {
    let short = false
    const w = world(undefined, (r, res) => (short && /^PUT node:\/files\?/.test(`${r.method} ${r.path}`) ? json(200, { size: 7 }) : res))
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    short = true
    await sandbox.filesystem.writeFile('a', 'x')
    expect(w.count(/^PUT node:\/files\?/)).toBe(1)
  })

  it('counts one lost server once, and rests longer while large files keep failing', async () => {
    let broken: RegExp | undefined
    const w = world(r => {
      if (broken?.test(r.path)) return Promise.reject(lost())
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    const now = vi.spyOn(Date, 'now')
    const start = performance.timeOrigin + performance.now()
    const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)) }
    const small = async (seconds: number) => {
      now.mockReturnValue(start + seconds * 1000)
      await sandbox.filesystem.writeFile('s', 'x')
      await flush()
      const before = w.count(/^PUT node:\/files\?/)
      await sandbox.filesystem.writeFile('s', 'x')
      return w.count(/^PUT node:\/files\?/) > before
    }
    try {
      now.mockReturnValue(start)
      broken = /^node:\/files/
      await Promise.all(['a', 'b', 'c'].map(name => sandbox.filesystem.writeFile(name, 'x')))
      broken = /^node:\/files\/open/
      expect(await small(6)).toBe(true) // three at once: still the short rest
      await sandbox.filesystem.writeFile('big', text(8 * MiB))
      expect(await small(12)).toBe(false) // small ones worked in between, and yet
      expect(await small(67)).toBe(true)
      await sandbox.filesystem.writeFile('big', text(8 * MiB)) // still broken after the long rest: another long one
      expect(await small(80)).toBe(false)
    } finally {
      now.mockRestore()
    }
  })

  it('keeps the channel when several files find the old token refused at once', async () => {
    let old = ''
    const w = world(r => {
      if (r.path.startsWith('node:') && old && r.headers.get('authorization') === old) return json(401, { error: 'INVALID_TOKEN' })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    old = w.requests.at(-1)!.headers.get('authorization')!
    await Promise.all(['a', 'b', 'c'].map(name => sandbox.filesystem.writeFile(name, 'x')))
    const before = w.count(/^PUT api:/)
    await sandbox.filesystem.writeFile('big', text(8 * MiB))
    expect(w.count(/^PUT api:/)).toBe(before)
    expect(w.count(/\/direct$/)).toBe(2)
  })

  it('leaves the server alone when it refuses new tokens too', async () => {
    const w = world(r => {
      if (r.path.startsWith('node:') && r.path !== 'node:/health' && w.count(/^PUT node:/) > 6) return json(401, { error: 'INVALID_TOKEN' })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('open', text(8 * MiB))
    expect(w.count(/^PUT node:/)).toBe(6)
    for (let i = 0; i < 10; i++) {
      await sandbox.filesystem.writeFile(`s${i}`, 'x')
      await new Promise(resolve => setImmediate(resolve))
    }
    expect(w.count(/^PUT node:\/files\?/)).toBeLessThanOrEqual(2)
    expect(w.count(/\/direct$/)).toBe(2)
    expect(w.count(/^PUT api:/)).toBe(10)
  })

  it('drops its half-written file on the machine when a write fails', async () => {
    const w = world(r => {
      if (/^node:\/files\/t\/x0\/0$/.test(r.path) && r.method === 'PUT') return json(409, { error: 'TRANSFER_CLOSED' })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('a', text(8 * MiB))
    expect(w.count(/^DELETE node:\/files\/t\/x0$/)).toBe(1)
    expect(w.count(/^PUT api:/)).toBe(1)
  })

  it('goes to the API as soon as one part is refused, and leaves no timers behind', async () => {
    const aborted: string[] = []
    const w = world((r, init) => {
      if (!/^node:\/files\/t\/x1\/\d/.test(r.path)) return
      if (/\/0$/.test(r.path)) return json(409, { error: 'TRANSFER_CLOSED' })
      return new Promise<Response>((_, reject) => {
        const stop = () => (aborted.push(r.path), reject(init.signal!.reason))
        init.signal!.aborted ? stop() : init.signal!.addEventListener('abort', stop)
      })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('a', text(8 * MiB))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    await withClockStopped(sandbox.filesystem.writeFile('b', text(8 * MiB)))
    expect(w.count(/^PUT api:/)).toBe(1)
    expect(aborted.length).toBeGreaterThan(0)
    await new Promise(resolve => setImmediate(resolve))
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not ask for a token before every file when the clock is wrong', async () => {
    const w = world(r => {
      if (r.path.endsWith('/direct')) return json(200, { url: `${node}/run`, token: 't1', expires_at: new Date(Date.now() + 2 * 60_000).toISOString() })
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('big', text(8 * MiB))
    for (let i = 0; i < 5; i++) await sandbox.filesystem.writeFile(`s${i}`, 'x')
    expect(w.count(/\/direct$/)).toBe(1)
    expect(w.count(/^PUT node:\/files\?/)).toBe(5)
  })

  it('stops the API download before fetching the file directly, and reads through the API if that fails', async () => {
    const signals: AbortSignal[] = []
    let stoppedFirst: boolean | undefined
    const w = world((r, init) => {
      if (r.method === 'GET' && r.path.startsWith('api:')) signals.push(init.signal!)
      if (r.path === 'node:/files/open') {
        stoppedFirst = signals[0].aborted
        return json(500, { error: 'exec channel' })
      }
    })
    const sandbox = await w.sandbox()
    const content = text(9 * MiB)
    w.files.set('big', Buffer.from(content))
    expect((await sandbox.filesystem.readFile('big')) === content).toBe(true)
    expect(stoppedFirst).toBe(true)
    expect(signals.map(s => s.aborted)).toEqual([true, false])
  })

  it('does not make files wait for a server that cannot be reached', async () => {
    let dead = true
    const w = world((r, init) => {
      if (dead && r.path.startsWith('node:')) return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    })
    const realNow = Date.now
    let ahead = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead)
    try {
      const sandbox = await w.sandbox()
      const content = text(9 * MiB)
      const write = async () => {
        const from = performance.now()
        await sandbox.filesystem.writeFile('big', content)
        return performance.now() - from
      }
      // The first large file waits two seconds, the next ones not at all.
      expect(await write()).toBeLessThan(3_500)
      expect(w.files.get('big')!.length).toBe(content.length)
      expect(await write()).toBeLessThan(1_500)
      expect(w.count(/\/direct$/)).toBe(1)
      // A minute later the server is asked again, and still no file waits for it.
      ahead += 61_000
      expect(await write()).toBeLessThan(1_500)
      expect(w.count(/\/direct$/)).toBe(2)
      expect(w.requests.filter(r => r.path.startsWith('node:')).every(r => r.path === 'node:/health')).toBe(true)
      // The server is back: used again.
      await new Promise(resolve => setTimeout(resolve, 2_100))
      dead = false
      ahead += 61_000
      await write()
      await new Promise(resolve => setTimeout(resolve, 50))
      await write()
      expect(w.count(/^PUT node:\/files\/t\//)).toBeGreaterThan(0)
    } finally {
      vi.restoreAllMocks()
    }
  }, 20_000)

  it('comes back to the channel after a failure, for small files too', async () => {
    let broken = false
    const w = world(r => {
      if (broken && r.path.startsWith('node:')) return json(500, { error: 'INTERNAL' })
    })
    const realNow = Date.now
    let ahead = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead)
    try {
      const sandbox = await w.sandbox()
      await sandbox.filesystem.writeFile('big', text(9 * MiB))
      broken = true
      await sandbox.filesystem.writeFile('small', 'a')
      broken = false
      ahead += 61_000
      await sandbox.filesystem.writeFile('small', 'b') // asks again, does not wait
      await new Promise(resolve => setTimeout(resolve, 20))
      const before = w.count(/^PUT api:/)
      await sandbox.filesystem.writeFile('small', 'c')
      expect(w.count(/^PUT api:/)).toBe(before)
      expect(w.files.get('small')!.toString()).toBe('c')
    } finally {
      vi.restoreAllMocks()
    }
  })

  it('says hello again when the channel sat idle past its token', async () => {
    let gone = false
    const w = world((r, init) => {
      if (gone && r.path.startsWith('node:')) return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)))
    })
    const realNow = Date.now
    let ahead = 0
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead)
    try {
      const sandbox = await w.sandbox()
      const content = text(9 * MiB)
      await sandbox.filesystem.writeFile('big', content)
      gone = true
      ahead += 20 * 60_000
      const from = performance.now()
      await sandbox.filesystem.writeFile('big2', content)
      expect(performance.now() - from).toBeLessThan(3_500)
      expect(w.files.get('big2')!.length).toBe(content.length)
    } finally {
      vi.restoreAllMocks()
    }
  }, 10_000)

  it('gives up a dead connection once, not three times over', async () => {
    const hangs = /^PUT node:\/files\/t\/x1\/0$/
    let givenUp = false
    const w = world((r, init) => {
      if (hangs.test(`${r.method} ${r.path}`)) return new Promise<Response>((_, reject) => init.signal!.addEventListener('abort', () => ((givenUp = true), reject(init.signal!.reason))))
    })
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('a', text(8 * MiB))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const writing = sandbox.filesystem.writeFile('b', text(8 * MiB))
    let waited = 0
    // The clock moves only while the connection hangs, not while the file is being compressed.
    while (!givenUp && waited < 200_000) {
      if (w.count(hangs) > 0) await vi.advanceTimersByTimeAsync(1_000), (waited += 1_000)
      await new Promise(resolve => setImmediate(resolve))
    }
    await withClockStopped(writing)
    expect(waited).toBeLessThan(40_000)
    expect(w.count(hangs)).toBe(1)
    expect(w.count(/^PUT api:/)).toBe(1)
  })

  it.each([false, true])('keeps the order of commands started together (channel: %s)', async channel => {
    const w = world()
    const sandbox = await w.sandbox()
    if (channel) await sandbox.filesystem.writeFile('big', text(8 * MiB))
    const before = w.requests.length
    await Promise.all([sandbox.runCommand('echo A'), sandbox.filesystem.remove('x'), sandbox.runCommand('echo B')])
    const order = w.requests.slice(before).filter(r => /\/run/.test(r.path)).map(r => /echo A|rm -rf|echo B/.exec(JSON.parse(r.body.toString()).cmd)?.[0])
    expect(order).toEqual(['echo A', 'rm -rf', 'echo B'])
    expect(w.count(/^POST node:\/run/)).toBe(channel ? 1 : 0)
  })

  it('forgets a machine when it is deleted', async () => {
    const w = world()
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('a', text(8 * MiB))
    const direct = (sandbox.getInstance() as { client: { direct: { ready(id: string, bytes: number): Promise<boolean> } } }).client.direct
    expect(await direct.ready('42', 1)).toBe(true)
    await sandbox.destroy()
    expect(await direct.ready('42', 1)).toBe(false)
  })

  it.each([
    ['the account has none', () => json(404, { error: 'DIRECT_NOT_AVAILABLE' })],
    ['the API is older', () => new Response('404 page not found\n', { status: 404 })],
    ['the address is not https', () => json(200, { url: 'http://evil.test/direct/v1/run', token: 't', expires_at: '2099-01-01T00:00:00Z' })],
  ])('works through the API, asking once, when %s', async (_, answer) => {
    const w = world(r => (r.path.endsWith('/direct') ? answer() : undefined))
    const sandbox = await w.sandbox()
    for (const name of ['a', 'b']) {
      const content = text(8 * MiB)
      await sandbox.filesystem.writeFile(name, content)
      expect((await sandbox.filesystem.readFile(name)) === content).toBe(true)
    }
    expect(w.count(/\/direct$/)).toBe(1)
    expect(w.requests.some(r => r.url.startsWith('http://evil') || r.path.startsWith('node:'))).toBe(false)
  })

  it('leaves alone a server that has the channel but not the file routes', async () => {
    const w = world(r => (r.path.startsWith('node:/files') ? new Response('<h1>404</h1>', { status: 404 }) : undefined))
    const sandbox = await w.sandbox()
    await sandbox.filesystem.writeFile('a', text(8 * MiB))
    await sandbox.filesystem.writeFile('b', text(8 * MiB))
    expect(w.count(/^POST node:/)).toBe(1)
    expect(w.count(/^PUT api:/)).toBe(2)
  })
})
