import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { InstanceSizeError, TIMEOUT_EXIT_CODE } from '@computesdk/provider'
import {
  buildSingleFileTarHeader,
  decodeSnapshotId,
  deriveOciTemplateId,
  encodeSnapshotId,
  extractSingleFileFromTar,
  mabox,
  maboxMetadata,
  normalizeShapeKey,
  parseProfileShapeMap,
} from '../index'
import { resolveConfig } from '../api'

interface MockRequest {
  method: string
  path: string
  headers: http.IncomingHttpHeaders
  body: Buffer
}

describe('@computesdk/mabox unit tests', () => {
  let server: http.Server
  let baseUrl: string
  const requests: MockRequest[] = []
  const files = new Map<string, Buffer>()
  const sandboxes = new Map<string, { observed: string; revision: number; node?: string }>()

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        requests.push({
          method: req.method ?? 'GET',
          path: `${url.pathname}${url.search}`,
          headers: req.headers,
          body,
        })

        const json = (status: number, data: unknown) => {
          const payload = Buffer.from(JSON.stringify(data), 'utf8')
          res.writeHead(status, {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
          })
          res.end(payload)
        }

        if (req.headers.authorization !== 'Bearer test-token') {
          json(401, { error: 'unauthorized' })
          return
        }

        if (req.method === 'GET' && url.pathname === '/v1/profiles') {
          json(200, {
            profiles: [
              {
                name: 'default',
                default_vcpu_count: 2,
                default_memory_mib: 2048,
                golden_snapshot: 'gs-default',
              },
              {
                name: 'ci-runner',
                default_vcpu_count: 8,
                default_memory_mib: 16384,
                golden_snapshot: 'gs-ci',
              },
            ],
          })
          return
        }

        if (req.method === 'POST' && url.pathname === '/v1/command') {
          const cmd = JSON.parse(body.toString('utf8')) as Record<string, unknown>
          const op = String(cmd.op)
          const sbId = String(cmd.sandbox ?? cmd.child_sandbox ?? '')

          if (op === 'create' || op === 'fork') {
            sandboxes.set(sbId, { observed: 'Running', revision: 1 })
            json(200, { sandbox: { sandbox: sbId, revision: 1, observed: 'Running' } })
            return
          }
          if (op === 'assign') {
            const cur = sandboxes.get(sbId) ?? { observed: 'Running', revision: 1 }
            cur.node = String(cmd.node_id ?? 'node-1')
            cur.revision += 1
            sandboxes.set(sbId, cur)
            json(200, { operation_id: `op-assign-${sbId}` })
            return
          }
          if (op === 'get') {
            const cur = sandboxes.get(sbId)
            if (!cur) {
              json(404, { error: 'not found' })
              return
            }
            json(200, {
              sandbox: sbId,
              tenant: cmd.tenant,
              observed: cur.observed,
              revision: cur.revision,
              assigned_node: cur.node ?? 'node-1',
              created_at_unix_ms: 1_700_000_000_000,
              spec: { vcpu_count: 2, memory_mib: 2048, hard_ttl_ms: 3_600_000 },
            })
            return
          }
          if (op === 'pause') {
            const cur = sandboxes.get(sbId)
            if (cur) {
              cur.observed = 'Paused'
              cur.revision += 1
            }
            json(200, { operation_id: `op-pause-${sbId}` })
            return
          }
          if (op === 'resume') {
            const cur = sandboxes.get(sbId)
            if (cur) {
              cur.observed = 'Running'
              cur.revision += 1
            }
            json(200, { operation_id: `op-resume-${sbId}` })
            return
          }
          if (op === 'destroy') {
            const cur = sandboxes.get(sbId)
            if (cur) {
              cur.observed = 'Stopped'
              cur.revision += 1
            }
            json(200, { operation_id: `op-destroy-${sbId}` })
            return
          }
        }

        if (req.method === 'GET' && url.pathname === '/v1/sandboxes') {
          const rows = [...sandboxes.entries()].map(([id, s]) => ({
            sandbox: id,
            observed: s.observed,
            revision: s.revision,
            assigned_node: s.node ?? 'node-1',
          }))
          json(200, { sandboxes: rows })
          return
        }

        if (req.method === 'GET' && url.pathname.startsWith('/v1/operation/')) {
          json(200, { operation: { phase: 'Succeeded' } })
          return
        }

        const execMatch = /^\/_mabox\/agent\/([^/]+)\/exec$/.exec(url.pathname)
        if (req.method === 'POST' && execMatch) {
          const payload = JSON.parse(body.toString('utf8')) as {
            args?: string[]
            env?: Record<string, string>
          }
          const shellCmd = payload.args?.[1] ?? ''
          if (shellCmd === 'timeout-me') {
            json(200, { exit_code: -1, timed_out: true, stdout_text: 'partial', stderr_text: '' })
            return
          }
          if (shellCmd === 'pwd') {
            json(200, { exit_code: 0, stdout_text: '/workspace\n', stderr_text: '' })
            return
          }
          if (shellCmd.includes('ls -la')) {
            json(200, {
              exit_code: 0,
              stdout_text: [
                'total 8',
                'drwxr-xr-x 2 root root 4096 Jan 1 00:00 .',
                'drwxr-xr-x 3 root root 4096 Jan 1 00:00 ..',
                '-rw-r--r-- 1 root root 12 Jan 1 00:00 hello.txt',
                'drwxr-xr-x 2 root root 4096 Jan 1 00:00 sub',
              ].join('\n'),
              stderr_text: '',
            })
            return
          }
          if (shellCmd === 'huge-output') {
            json(200, {
              exit_code: 0,
              stdout_text: 'X'.repeat(4096),
              stderr_text: '',
            })
            return
          }
          json(200, {
            exit_code: 0,
            stdout_text: `ran:${shellCmd}`,
            stderr_text: '',
          })
          return
        }

        const rawFsMatch = /^\/_mabox\/agent\/([^/]+)\/fs\/raw$/.exec(url.pathname)
        if (rawFsMatch) {
          const filePath = url.searchParams.get('path') ?? ''
          if (req.method === 'PUT') {
            files.set(filePath, Buffer.from(body))
            json(200, { bytes_written: body.length })
            return
          }
          if (req.method === 'GET') {
            const buf = files.get(filePath)
            if (!buf) {
              json(404, { error: 'not found' })
              return
            }
            const rangeHeader = req.headers.range
            if (rangeHeader) {
              if (buf.length === 0) {
                res.writeHead(416, { 'Content-Range': 'bytes */0' })
                res.end()
                return
              }
              const m = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader)
              if (m) {
                const start = Number(m[1])
                const reqEnd = m[2] ? Number(m[2]) : buf.length - 1
                const end = Math.min(reqEnd, buf.length - 1)
                const slice = buf.subarray(start, end + 1)
                res.writeHead(206, {
                  'Content-Type': 'application/octet-stream',
                  'Content-Length': slice.length,
                  'Content-Range': `bytes ${start}-${end}/${buf.length}`,
                  'Accept-Ranges': 'bytes',
                })
                res.end(slice)
                return
              }
            }
            res.writeHead(200, {
              'Content-Type': 'application/octet-stream',
              'Content-Length': buf.length,
            })
            res.end(buf)
            return
          }
        }

        const statMatch = /^\/_mabox\/agent\/([^/]+)\/fs\/stat$/.exec(url.pathname)
        if (req.method === 'POST' && statMatch) {
          const payload = JSON.parse(body.toString('utf8')) as { path: string }
          json(200, { exists: files.has(payload.path) })
          return
        }

        const removeMatch = /^\/_mabox\/agent\/([^/]+)\/fs\/remove$/.exec(url.pathname)
        if (req.method === 'POST' && removeMatch) {
          const payload = JSON.parse(body.toString('utf8')) as { path: string }
          files.delete(payload.path)
          json(200, { removed: true })
          return
        }

        const ldsMatch = /^\/v1\/sandboxes\/([^/]+)\/live-disk-snapshots$/.exec(url.pathname)
        if (req.method === 'POST' && ldsMatch) {
          json(200, { operation_id: 'op-lds-1' })
          return
        }

        const ckptListMatch = /^\/v1\/sandboxes\/([^/]+)\/checkpoints$/.exec(url.pathname)
        if (req.method === 'GET' && ckptListMatch) {
          json(200, {
            checkpoints: [{ checkpoint_id: 'snap-1', created_at_unix_ms: 1_700_000_000_000 }],
          })
          return
        }

        const ckptDelMatch = /^\/v1\/sandboxes\/([^/]+)\/checkpoints\/([^/]+)$/.exec(url.pathname)
        if (req.method === 'DELETE' && ckptDelMatch) {
          json(200, { deleted: true })
          return
        }

        if (req.method === 'POST' && url.pathname === '/v1/volumes') {
          const payload = JSON.parse(body.toString('utf8')) as {
            volume_id: string
            size_mib: number
          }
          json(200, {
            volume: {
              volume_id: payload.volume_id,
              size_mib: payload.size_mib,
              driver: 'block_ublk',
              created_at_unix_ms: 1_700_000_000_000,
            },
          })
          return
        }

        if (req.method === 'GET' && url.pathname === '/v1/volumes') {
          json(200, {
            volumes: [{ volume_id: 'data-vol', size_mib: 4096 }],
          })
          return
        }

        if (req.method === 'GET' && url.pathname === '/v1/volumes/data-vol') {
          json(200, { volume: { volume_id: 'data-vol', size_mib: 4096 } })
          return
        }

        if (req.method === 'GET' && url.pathname === '/v1/volumes/missing') {
          json(404, { error: 'not found' })
          return
        }

        if (req.method === 'DELETE' && url.pathname.startsWith('/v1/volumes/')) {
          json(200, { deleted: true })
          return
        }

        json(404, { error: `Unhandled ${req.method} ${url.pathname}` })
      })
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address() as AddressInfo
    baseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  })

  beforeEach(() => {
    requests.length = 0
    files.clear()
    sandboxes.clear()
  })

  it('declares metadata, sizes, lifetime, pause, and command limits', () => {
    const meta = maboxMetadata()
    expect(meta.name).toBe('mabox')
    expect(meta.sandbox.pause).toEqual({ memory: true })
    expect(meta.sandbox.lifetime).toEqual({
      defaultMs: 3_600_000,
      maxMs: 24 * 3_600_000,
      extendable: false,
    })
    expect(meta.sandbox.commandLimit).toEqual({
      defaultMs: 300_000,
      maxMs: 3_600_000,
    })

    const xl = meta.sizes.resolve('xl')
    expect(xl.status).toBe('supported')
    if (xl.status === 'supported') {
      expect(xl.resolved).toEqual({ vcpus: 8, memoryMiB: 16_384 })
    }

    const withSnap = meta.sizes.resolve('md', { snapshotId: 'sb-1::snap-1' })
    expect(withSnap.status).toBe('unsupported')

    expect(() => meta.sizes.resolve('md', { cpus: 4 } as never)).toThrow(InstanceSizeError)
  })

  it('validates config and rejects cleartext HTTP to remote hosts', () => {
    const prevKey = process.env.MABOX_API_KEY
    const prevTok = process.env.MABOX_CONTROL_API_TOKEN
    delete process.env.MABOX_API_KEY
    delete process.env.MABOX_CONTROL_API_TOKEN
    try {
      expect(() => resolveConfig({})).toThrow(/Missing Mabox API key/)
      expect(() =>
        resolveConfig({ apiKey: 'tok', apiUrl: 'http://remote.example.com' }),
      ).toThrow(/cleartext HTTP/)
      const cfg = resolveConfig({ apiKey: 'tok', apiUrl: 'http://127.0.0.1:8080' })
      expect(cfg.apiUrl).toBe('http://127.0.0.1:8080')
      expect(cfg.edgeUrl).toBe('http://127.0.0.1:8080')
    } finally {
      if (prevKey !== undefined) process.env.MABOX_API_KEY = prevKey
      if (prevTok !== undefined) process.env.MABOX_CONTROL_API_TOKEN = prevTok
    }
  })

  it('runs helper utilities cleanly (snapshot IDs, shape maps, USTAR tar)', () => {
    expect(decodeSnapshotId(encodeSnapshotId('sb-1', 'ckpt-9'))).toEqual({
      sourceSandbox: 'sb-1',
      checkpointId: 'ckpt-9',
    })
    expect(normalizeShapeKey('8c/16g')).toBe('8x16384')
    expect(normalizeShapeKey('2x2048')).toBe('2x2048')
    const map = parseProfileShapeMap(
      JSON.stringify([{ name: 'ci-runner', default_vcpu_count: 8, default_memory_mib: 16384, golden_snapshot: 'g1' }]),
      '2c/2g=default',
    )
    expect(map.get('8x16384')).toBe('ci-runner')
    expect(map.get('2x2048')).toBe('default')
    expect(deriveOciTemplateId('oci://node:20-alpine', 2, 2048)).toMatch(/^oci-node-20-alpine-[0-9a-f]{8}-2c-2048m$/)

    const payload = Buffer.from('hello mabox tar')
    const header = buildSingleFileTarHeader('hello.txt', payload.length)
    const pad = Buffer.alloc(512 - (payload.length % 512), 0)
    const tar = Buffer.concat([header, payload, pad, Buffer.alloc(1024, 0)])
    expect(extractSingleFileFromTar(tar).toString('utf8')).toBe('hello mabox tar')
  })

  it('supports sandbox lifecycle, exec, timeout, pause/resume, preview URL, and Edge FS including Range striping', async () => {
    const provider = mabox({
      apiKey: 'test-token',
      apiUrl: baseUrl,
      previewDomain: 'preview.mabox.dev',
      tenant: 'unit-tenant',
    })

    const sb = await provider.instances.create({ sizeClass: 'xl', envs: { APP_ENV: 'prod' } })
    expect(sb.sandboxId).toMatch(/^csdk-/)

    // Verify 8C/16G matched discovered `ci-runner` Golden Snapshot profile.
    const createReq = requests.find(
      (r) => r.method === 'POST' && r.path === '/v1/command' && JSON.parse(r.body.toString('utf8')).op === 'create',
    )
    expect(createReq).toBeDefined()
    const createJson = JSON.parse(createReq!.body.toString('utf8')) as Record<string, unknown>
    expect(createJson.profile).toBe('ci-runner')
    expect((createJson.spec as Record<string, unknown>).vcpu_count).toBe(8)
    expect((createJson.spec as Record<string, unknown>).memory_mib).toBe(16384)

    // Command execution + timeout mapping to 124
    const res = await sb.runCommand('echo hi')
    expect(res.exitCode).toBe(0)
    expect(res.stdout).toBe('ran:echo hi')

    const timedOut = await sb.runCommand('timeout-me', { timeout: 5000 })
    expect(timedOut.exitCode).toBe(TIMEOUT_EXIT_CODE)

    // Preview URL
    expect(await sb.getUrl({ port: 3000 })).toBe(`https://3000-${sb.sandboxId}.preview.mabox.dev`)

    // Edge FS write + 5 MiB multi-range 206 striped read + 0-byte 416 read
    const largeText = 'A'.repeat(5 * 1024 * 1024)
    await sb.filesystem.writeFile('/tmp/large.txt', largeText)
    const readBack = await sb.filesystem.readFile('/tmp/large.txt')
    expect(readBack.length).toBe(largeText.length)
    expect(readBack).toBe(largeText)

    const rangeGets = requests.filter(
      (r) => r.method === 'GET' && r.path.includes('/fs/raw') && r.headers.range,
    )
    expect(rangeGets.length).toBeGreaterThanOrEqual(2)

    await sb.filesystem.writeFile('/tmp/empty.txt', '')
    expect(await sb.filesystem.readFile('/tmp/empty.txt')).toBe('')
    expect(await sb.filesystem.exists('/tmp/empty.txt')).toBe(true)
    await sb.filesystem.remove('/tmp/empty.txt')
    expect(await sb.filesystem.exists('/tmp/empty.txt')).toBe(false)

    const entries = await sb.filesystem.readdir('/workspace')
    expect(entries.map((e) => `${e.type}:${e.name}`)).toEqual(['file:hello.txt', 'directory:sub'])

    // Pause, resume, info, list, destroy
    expect(sb.pause).toBeDefined()
    expect(sb.resume).toBeDefined()
    await sb.pause!()
    expect((await sb.getInfo()).status).toBe('stopped')
    await sb.resume!()
    expect((await sb.getInfo()).status).toBe('running')

    const listed = await provider.instances.list()
    expect(listed.some((item) => item.sandboxId === sb.sandboxId)).toBe(true)

    await sb.destroy()
    expect(await provider.instances.getById(sb.sandboxId)).toBeNull()
  })

  it('supports snapshots (live disk + fork restore) and persistent volumes', async () => {
    const provider = mabox({ apiKey: 'test-token', apiUrl: baseUrl, tenant: 'unit-tenant' })
    const volumeApi = provider.volume!
    const snapshotApi = provider.snapshot!

    const vol = await volumeApi.create({ name: 'data-vol', sizeBytes: 4 * 1024 * 1024 * 1024 })
    expect(vol.id).toBe('data-vol')
    expect(await volumeApi.get('missing')).toBeNull()
    expect((await volumeApi.list!()).map((v) => v.id)).toEqual(['data-vol'])

    const sb = await provider.instances.create({
      volumes: [{ volume: vol, mountPath: '/mnt/data' }],
    })

    const snap = await snapshotApi.create(sb.sandboxId, { name: 'after-setup' })
    expect(snap.id).toContain(`${sb.sandboxId}::`)

    const snaps = await snapshotApi.list({ instanceId: sb.sandboxId })
    expect(snaps.length).toBe(1)

    const forked = await provider.instances.create({ snapshotId: snap.id })
    expect(forked.sandboxId).toMatch(/^csdk-/)

    await snapshotApi.delete(snap.id)
    await volumeApi.delete(vol.id!)
  })

  it('preserves base URL path prefixes on API requests and proxy URLs', async () => {
    const prefixedProvider = mabox({
      apiKey: 'test-token',
      apiUrl: `${baseUrl}/mabox-gw`,
      tenant: 'unit-tenant',
    })

    // The mock server does not mount /mabox-gw/*, so we expect a 404 whose
    // recorded request path preserves the /mabox-gw prefix.
    await expect(prefixedProvider.instances.list()).rejects.toThrow(/\/v1\/sandboxes/)
    expect(requests[0]?.path).toBe('/mabox-gw/v1/sandboxes?tenant=unit-tenant')
  })

  it('aborts oversized JSON and raw file responses when maxResponseBytes is exceeded', async () => {
    const cappedProvider = mabox({
      apiKey: 'test-token',
      apiUrl: baseUrl,
      tenant: 'unit-tenant',
      maxResponseBytes: 1024,
    })

    const sb = await cappedProvider.instances.create()
    await expect(sb.runCommand('huge-output')).rejects.toThrow(/exceeded limit of 1024 bytes/)

    files.set('/tmp/too-big.bin', Buffer.alloc(4096, 0x42))
    await expect(sb.filesystem.readFile('/tmp/too-big.bin')).rejects.toThrow(
      /exceeded limit of 1024 bytes/,
    )
  })
})
