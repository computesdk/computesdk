import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => {
  class NotFoundError extends Error {
    status = 404
    code = 'not_found'
  }

  type Call = { method: string; args: unknown[] }
  type ExecResult = {
    state: string
    exitCode?: number
    stdout?: string
    stderr?: string
    durationSeconds?: number
  }

  const state = {
    calls: [] as Call[],
    clientOptions: [] as Array<Record<string, unknown>>,
    states: new Map<string, string>(),
    missing: new Set<string>(),
    execResult: undefined as ExecResult | undefined,
    pages: [] as string[][],
    snapshotDeleteMissing: false,
    extraSnapshots: 0,
    /** Sandboxes kept until deleted: no deleteAt. */
    undated: new Set<string>(),
  }

  const record = (method: string, ...args: unknown[]) => state.calls.push({ method, args })

  const info = (id: string) => ({
    id,
    object: 'sandbox',
    name: 'named',
    labels: { team: 'a' },
    state: state.states.get(id) ?? 'running',
    vcpu: 2,
    memoryGB: 4,
    diskGB: 10,
    createdAt: '2026-09-25T00:00:00.000Z',
    deleteAt: state.undated.has(id) ? null : '2026-09-25T00:30:00.000Z',
  })

  class Sandbox {
    id: string
    constructor(_client: unknown, value: { id: string }) {
      this.id = value.id
    }
    get state() {
      return info(this.id).state
    }
    get info() {
      return info(this.id)
    }
    refresh = vi.fn(async () => {
      record('refresh', this.id)
      return this
    })
    update = vi.fn(async (input: Record<string, unknown>) => {
      record('update', this.id, input)
      return this
    })
    pause = vi.fn(async () => {
      record('pause', this.id)
      state.states.set(this.id, 'paused')
      return this
    })
    resume = vi.fn(async () => {
      record('resume', this.id)
      state.states.set(this.id, 'running')
      return this
    })
    exec = vi.fn(async (command: unknown, options: Record<string, unknown> = {}) => {
      record('exec', command, options)
      return (
        state.execResult ?? {
          state: 'exited',
          exitCode: 0,
          stdout: 'ok\n',
          stderr: '',
          durationSeconds: 0.007,
        }
      )
    })
    execStream = vi.fn((command: unknown, options: Record<string, unknown> = {}) => {
      record('execStream', command, options)
      const ended = { state: 'exited', exitCode: 0, durationSeconds: 0.007 }
      return {
        async *[Symbol.asyncIterator]() {
          yield { offset: 0, stream: 'stdout', text: 'ok\n' }
          yield { offset: 3, stream: 'stderr', text: 'warn\n' }
        },
        wait: async () => ended,
      }
    })
    spawn = vi.fn(async (command: unknown, options: Record<string, unknown> = {}) => {
      record('spawn', command, options)
      return { id: 'prc_1' }
    })
    snapshot = vi.fn(async (options: Record<string, unknown>) => {
      record('snapshot', this.id, options)
      return {
        id: 'snp_1',
        object: 'snapshot',
        name: options.name,
        state: 'making',
        labels: {},
        sizeBytes: 0,
        storedBytes: 0,
        parentId: this.id,
        createdAt: '2026-09-25T01:00:00.000Z',
      }
    })
    previews = {
      create: vi.fn(async (port: number, input: Record<string, unknown>) => {
        record('previews.create', port, input)
        const url = `https://${port}-${this.id}.runtimehost.com/`
        return input.visibility === 'public' ? { url } : { url, token: 'tok' }
      }),
    }
    files = {
      read: vi.fn(async (path: string) => {
        record('files.read', path)
        if (path.startsWith('/nonexistent')) throw new NotFoundError('No such file.')
        return new TextEncoder().encode('content')
      }),
      write: vi.fn(async (path: string, data: string) => record('files.write', path, data)),
      mkdir: vi.fn(async (path: string, options: unknown) => record('files.mkdir', path, options)),
      list: vi.fn(async (query: { path: string }) => {
        record('files.list', query)
        const { path } = query
        return {
          truncated: false,
          items: [
            {
              path: `${path}/a.txt`,
              exists: true,
              name: 'a.txt',
              type: 'file',
              size: 3,
              modifiedAt: '2026-09-25T00:00:00.000Z',
            },
            {
              path: `${path}/sub`,
              exists: true,
              name: 'sub',
              type: 'directory',
              size: 0,
              modifiedAt: '2026-09-25T00:00:00.000Z',
            },
            {
              path: `${path}/link`,
              exists: true,
              name: 'link',
              type: 'symlink',
              size: 4,
              modifiedAt: '2026-09-25T00:00:00.000Z',
            },
          ],
        }
      }),
      stat: vi.fn(async (path: string) => {
        record('files.stat', path)
        return { path, exists: path === '/tmp/there' }
      }),
      remove: vi.fn(async (path: string, options: unknown) => {
        record('files.remove', path, options)
        return { path, removed: true }
      }),
    }
  }

  class Runtime {
    sandboxes = {
      create: vi.fn(async (body: Record<string, unknown>, options: Record<string, unknown>) => {
        record('sandboxes.create', body, options)
        return new Sandbox(null, { id: 'sbx_new' })
      }),
      get: vi.fn(async (id: string) => {
        record('sandboxes.get', id)
        if (state.missing.has(id)) throw new NotFoundError('No such sandbox.')
        if (id === 'sbx_broken')
          throw Object.assign(new Error('Service unavailable.'), { status: 503 })
        return new Sandbox(null, { id })
      }),
      delete: vi.fn(async (id: string) => {
        record('sandboxes.delete', id)
        if (state.missing.has(id)) throw new NotFoundError('No such sandbox.')
        if (id === 'sbx_broken')
          throw Object.assign(new Error('Service unavailable.'), { status: 503 })
        state.states.set(id, 'deleted')
        return { ...info(id), deletedAt: '2026-09-25T00:10:00.000Z' }
      }),
      snapshot: vi.fn(async (id: string, options: Record<string, unknown>) => {
        record('sandboxes.snapshot', id, options)
        return {
          id: 'snp_1',
          object: 'snapshot',
          name: options.name,
          state: 'making',
          labels: {},
          sizeBytes: 0,
          storedBytes: 0,
          parentId: id,
          createdAt: '2026-09-25T01:00:00.000Z',
        }
      }),
      list: vi.fn(() => {
        record('sandboxes.list')
        return {
          async *[Symbol.asyncIterator]() {
            for (const ids of state.pages) for (const id of ids) yield info(id)
          },
        }
      }),
    }
    snapshots = {
      list: vi.fn((filter: Record<string, unknown>) => {
        record('snapshots.list', filter)
        const snapshot = (id: string) => ({
          id,
          object: 'snapshot',
          name: id.slice(4),
          state: 'ready',
          labels: {},
          sizeBytes: 0,
          storedBytes: 0,
          parentId: 'sbx_1',
          createdAt: '2026-09-25T02:00:00.000Z',
        })
        return {
          async *[Symbol.asyncIterator]() {
            yield snapshot('snp_a')
            for (let n = 0; n < state.extraSnapshots; n++) yield snapshot(`snp_${n}`)
          },
        }
      }),
      delete: vi.fn(async (id: string) => {
        record('snapshots.delete', id)
        if (state.snapshotDeleteMissing) throw new NotFoundError('No such snapshot.')
      }),
    }
    constructor(options: Record<string, unknown>) {
      state.clientOptions.push(options)
    }
  }

  return { NotFoundError, Runtime, Sandbox, state }
})

vi.mock('withruntime', () => ({
  Runtime: h.Runtime,
  Sandbox: h.Sandbox,
  NotFoundError: h.NotFoundError,
}))

import { runtime } from '../index'

function provider(config: Parameters<typeof runtime>[0] = {}) {
  return runtime({ apiKey: 'rk_test', ...config })
}

const calls = (method: string) => h.state.calls.filter((call) => call.method === method)

beforeEach(() => {
  h.state.calls = []
  h.state.clientOptions = []
  h.state.states.clear()
  h.state.missing.clear()
  h.state.execResult = undefined
  h.state.pages = []
  h.state.snapshotDeleteMissing = false
  h.state.extraSnapshots = 0
  h.state.undated.clear()
})

describe('create', () => {
  it('maps ComputeSDK options onto Runtime create fields', async () => {
    const controller = new AbortController()
    const sandbox = await provider({
      create: { vcpu: 1, labels: { team: 'agents' } },
    }).sandbox.create({
      templateId: 'node-22',
      name: 'worker-1',
      metadata: { job: 'build', attempt: 2 },
      timeout: 90_500,
      vcpus: 4,
      memoryMiB: 8192,
      diskMiB: 20480,
      signal: controller.signal,
    })

    expect(sandbox.sandboxId).toBe('sbx_new')
    expect(sandbox.provider).toBe('runtime')
    const [body, options] = calls('sandboxes.create')[0].args
    expect(body).toEqual({
      image: 'node-22',
      name: 'worker-1',
      labels: { team: 'agents', job: 'build', attempt: '2' },
      deleteAfterSeconds: 91,
      vcpu: 4,
      // MiB to Runtime's GB (10^9 bytes): 8 GiB is 8.59 GB, never less memory than asked.
      memoryGB: 8.589934592,
      diskGB: 21.47483648,
    })
    expect(options).toEqual({ signal: controller.signal })
    expect(h.state.clientOptions).toEqual([{ apiKey: 'rk_test' }])
  })

  it('gives a sandbox with no timeout a 30-minute lifetime, unless the config sets one', async () => {
    await provider().sandbox.create()
    expect(calls('sandboxes.create')[0].args[0]).toEqual({ deleteAfterSeconds: 1800 })
    await provider({ create: { deleteAfterSeconds: 0 } }).sandbox.create()
    expect(calls('sandboxes.create')[1].args[0]).toEqual({ deleteAfterSeconds: 0 })
  })

  it('reads the create fields SDK 0.x named and drops the ones Runtime no longer takes', async () => {
    await provider({
      create: { memoryMiB: 2048, diskMiB: 10240, timeoutSeconds: 600, region: 'us-east', funding: 'trial' },
    }).sandbox.create()
    expect(calls('sandboxes.create')[0].args[0]).toEqual({
      memoryGB: 2.147483648,
      diskGB: 10.73741824,
      deleteAfterSeconds: 600,
    })
  })

  it("sends Runtime's cpu class, from the config or per call, and refuses any other", async () => {
    await provider({ create: { cpu: 'max' } }).sandbox.create()
    await provider().sandbox.create({ cpu: 'max', vcpus: 2 } as never)
    await provider({ create: { cpu: 'max' } }).sandbox.create({ cpu: 'standard' } as never)
    const bodies = calls('sandboxes.create').map((call) => call.args[0])
    expect(bodies[0]).toEqual({ cpu: 'max', deleteAfterSeconds: 1800 })
    expect(bodies[1]).toEqual({ cpu: 'max', vcpu: 2, deleteAfterSeconds: 1800 })
    expect(bodies[2]).toEqual({ cpu: 'standard', deleteAfterSeconds: 1800 })
    await expect(provider().sandbox.create({ cpu: 'fast' } as never)).rejects.toThrow(/standard' or 'max/)
    expect(calls('sandboxes.create')).toHaveLength(3)
  })

  it("sends Runtime's own create fields given per call, over the configured ones", async () => {
    await provider({ create: { user: 'root', idlePauseSeconds: 300 } }).sandbox.create({
      idlePauseSeconds: 0,
      autoWake: false,
      restoreHistoryDays: 7,
      deleteProtection: true,
      maxCost: '5.00',
      doors: [],
      copies: 2,
      makePassword: true,
      getOrCreate: true,
      memoryGB: 4,
      diskGB: 20,
    } as never)
    expect(calls('sandboxes.create')[0].args[0]).toEqual({
      user: 'root',
      idlePauseSeconds: 0,
      autoWake: false,
      restoreHistoryDays: 7,
      deleteProtection: true,
      maxCost: '5.00',
      doors: [],
      copies: 2,
      makePassword: true,
      getOrCreate: true,
      memoryGB: 4,
      diskGB: 20,
      deleteAfterSeconds: 1800,
    })
  })

  it("never sends ComputeSDK's own create options, nor other providers' native ones", async () => {
    await provider().sandbox.create({
      ephemeral: true,
      ports: [3000],
      cpu: 2,
      memory: 4096,
      resources: { vcpus: 2 },
      size: 'small',
      cpuType: 'zen3',
      // Generic names other adapters read in their own shapes: Runtime takes these from config.create only.
      network: 'none',
      run: ['echo hi'],
      user: 'alice',
      secrets: ['TOKEN'],
      start: 'npm start',
      env: { A: '1' },
      files: { '/a': 'b' },
      labels: { team: 'a' },
      networks: ['n'],
      schedule: '* * * * *',
      source: 'x',
      deleteAfterSeconds: 0,
    } as never)
    expect(calls('sandboxes.create')[0].args[0]).toEqual({ deleteAfterSeconds: 1800 })
  })

  it('mounts one volume at create, by ID or name', async () => {
    await provider().sandbox.create({
      volumes: [{ volume: 'cache', mountPath: '/mnt/cache' }],
    } as never)
    expect(calls('sandboxes.create')[0].args[0]).toMatchObject({
      volumes: [{ volume: 'cache', path: '/mnt/cache' }],
    })
  })

  it('starts from a snapshot and drops a configured image', async () => {
    await provider({ create: { image: 'base' } }).sandbox.create({ snapshotId: 'snp_1' })
    expect(calls('sandboxes.create')[0].args[0]).toEqual({ from: 'snp_1', deleteAfterSeconds: 1800 })
  })

  it('refuses an image and a snapshot together before creating anything', async () => {
    await expect(
      provider().sandbox.create({ templateId: 'node-22', snapshotId: 'snp_1' }),
    ).rejects.toThrow(/image or a snapshot, not both/)
    expect(calls('sandboxes.create')).toHaveLength(0)
  })

  it('rejects invalid environment variable names before creating anything', async () => {
    await expect(provider().sandbox.create({ envs: { 'BAD-NAME': 'x' } })).rejects.toThrow(
      /Invalid environment variable name/,
    )
    expect(calls('sandboxes.create')).toHaveLength(0)
  })

  it('rejects a non-positive timeout before creating anything', async () => {
    await expect(provider().sandbox.create({ timeout: 0 })).rejects.toMatchObject({ code: 'invalid' })
    expect(calls('sandboxes.create')).toHaveLength(0)
  })

  it('reuses one client per provider', async () => {
    const compute = provider()
    await compute.sandbox.create()
    await compute.sandbox.create()
    expect(h.state.clientOptions).toHaveLength(1)
  })
})

describe('runCommand', () => {
  it('gives create-time envs to the sandbox itself, and sends only the command env per command', async () => {
    const sandbox = await provider({ create: { env: { C: '0' } } }).sandbox.create({
      envs: { A: '1', B: '2' },
    })
    expect(calls('sandboxes.create')[0].args[0]).toMatchObject({ env: { C: '0', A: '1', B: '2' } })
    await sandbox.runCommand('echo "$A $B"', {
      env: { B: 'override' },
      cwd: '/workspace',
      timeout: 5_000,
    })

    expect(calls('exec')[0].args).toEqual([
      'echo "$A $B"',
      { cwd: '/workspace', env: { B: 'override' }, timeoutSeconds: 5 },
    ])
  })

  it("sends envs past Runtime's create cap (32 vars, 32768 bytes) with every command, as 0.1.x did", async () => {
    const many = Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`V${i}`, String(i)]))
    const byCount = await provider({ create: { env: { C: '0' } } }).sandbox.create({ envs: many })
    const big = { A: 'x'.repeat(32_768) }
    const byBytes = await provider().sandbox.create({ envs: big })
    const [first, second] = calls('sandboxes.create').map((call) => call.args[0])
    expect(first).toEqual({ env: { C: '0' }, deleteAfterSeconds: 1800 })
    expect(second).toEqual({ deleteAfterSeconds: 1800 })
    await byCount.runCommand('true', { env: { V0: 'override' } })
    await byBytes.runCommand('true', { background: true })
    expect(calls('exec')[0].args).toEqual(['true', { env: { ...many, V0: 'override' } }])
    expect(calls('spawn')[0].args).toEqual(['true', { env: big }])
  })

  it('sends envs that fill the cap exactly on the create', async () => {
    const full = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`V${i}`, String(i)]))
    await provider().sandbox.create({ envs: full })
    await provider().sandbox.create({ envs: { A: 'x'.repeat(32_767) } })
    const [first, second] = calls('sandboxes.create').map((call) => call.args[0])
    expect(first).toMatchObject({ env: full })
    expect(second).toMatchObject({ env: { A: 'x'.repeat(32_767) } })
  })

  it('runs a sandbox reached by getById as its create did: Runtime holds its env', async () => {
    const created = await provider().sandbox.create({ envs: { A: '1' } })
    const sandbox = await provider().sandbox.getById(created.sandboxId)
    await created.runCommand('true')
    await sandbox?.runCommand('true')
    expect(calls('exec').map((call) => call.args)).toEqual([['true', {}], ['true', {}]])
  })

  it('reports a timed-out command as exit code 124', async () => {
    h.state.execResult = { state: 'timed_out', stdout: 'starting\n', stderr: '', durationSeconds: 5.001 }
    const sandbox = await provider().sandbox.create()
    const result = await sandbox.runCommand('sleep 60', { timeout: 5_000 })
    expect(result).toEqual({ stdout: 'starting\n', stderr: '', exitCode: 124, durationMs: 5_001 })
  })

  it('reports 124 for a timed-out command that Runtime killed (exit code -9)', async () => {
    h.state.execResult = { state: 'timed_out', exitCode: -9, stdout: '', stderr: '', durationSeconds: 1.013 }
    const sandbox = await provider().sandbox.create()
    expect((await sandbox.runCommand('sleep 5', { timeout: 1_000 })).exitCode).toBe(124)
  })

  it('reports a command killed by a signal as 128 plus the signal, as a shell does', async () => {
    h.state.execResult = { state: 'killed', exitCode: -15, stdout: '', stderr: '', durationSeconds: 0.002 }
    const sandbox = await provider().sandbox.create()
    expect((await sandbox.runCommand("sh -c 'kill -TERM $$'")).exitCode).toBe(143)
  })

  it('keeps a non-zero exit code', async () => {
    h.state.execResult = { state: 'exited', exitCode: 3, stdout: '', stderr: 'err\n', durationSeconds: 0.004 }
    const sandbox = await provider().sandbox.create()
    expect((await sandbox.runCommand('exit 3')).exitCode).toBe(3)
  })

  it('starts background commands as Runtime processes', async () => {
    const sandbox = await provider().sandbox.create({ envs: { A: '1' } })
    const result = await sandbox.runCommand('sleep 1', { background: true })

    expect(result.exitCode).toBe(0)
    expect(calls('exec')).toHaveLength(0)
    expect(calls('spawn')[0].args).toEqual(['sleep 1', {}])
  })

  it('streams through Runtime rather than the in-sandbox bridge', async () => {
    const sandbox = await provider().sandbox.create()
    const out: string[] = []
    const err: string[] = []
    const result = await sandbox.runCommand('printf ok', {
      onStdout: (text) => out.push(text),
      onStderr: (text) => err.push(text),
    })

    expect(out).toEqual(['ok\n'])
    expect(err).toEqual(['warn\n'])
    expect(result).toEqual({ stdout: 'ok\n', stderr: 'warn\n', exitCode: 0, durationMs: 7 })
    // One call: the command itself, with no daemon bootstrap before it.
    expect(calls('execStream')).toHaveLength(1)
    expect(calls('execStream')[0].args[0]).toBe('printf ok')
    expect(calls('exec')).toHaveLength(0)
  })

  it('rejects invalid timeouts before contacting Runtime', async () => {
    const sandbox = await provider().sandbox.create()
    await expect(sandbox.runCommand('true', { timeout: Number.NaN })).rejects.toThrow(
      /positive finite/,
    )
    await expect(sandbox.runCommand('true', { timeout: 86_400_001 })).rejects.toThrow(/24 hours/)
    expect(calls('exec')).toHaveLength(0)
  })
})

describe('lifecycle', () => {
  it('returns null for a missing or deleted sandbox, keeps a paused one, and rethrows other failures', async () => {
    h.state.missing.add('sbx_gone')
    h.state.states.set('sbx_deleted', 'deleted')
    h.state.states.set('sbx_paused', 'paused')
    const compute = provider()

    await expect(compute.sandbox.getById('sbx_gone')).resolves.toBeNull()
    await expect(compute.sandbox.getById('sbx_deleted')).resolves.toBeNull()
    await expect(compute.sandbox.getById('sbx_broken')).rejects.toThrow(/Service unavailable/)
    expect((await compute.sandbox.getById('sbx_paused'))?.sandboxId).toBe('sbx_paused')
    expect((await compute.sandbox.getById('sbx_live'))?.sandboxId).toBe('sbx_live')
  })

  it('deletes the sandbox on destroy, never stops it, and treats a missing one as destroyed', async () => {
    h.state.missing.add('sbx_gone')
    const compute = provider()

    await compute.sandbox.destroy('sbx_gone')
    await compute.sandbox.destroy('sbx_live')
    const sandbox = await compute.sandbox.create()
    await sandbox.destroy()

    expect(calls('sandboxes.delete').map((call) => call.args[0])).toEqual([
      'sbx_gone',
      'sbx_live',
      'sbx_new',
    ])
    expect(h.state.states.get('sbx_live')).toBe('deleted')
    await expect(compute.sandbox.getById('sbx_live')).resolves.toBeNull()
  })

  it('rethrows a destroy that failed', async () => {
    await expect(provider().sandbox.destroy('sbx_broken')).rejects.toThrow(/Service unavailable/)
  })

  it('lists every live sandbox across pages', async () => {
    h.state.pages = [['sbx_1', 'sbx_2'], ['sbx_3']]
    const listed = await provider().sandbox.list()
    expect(listed.map((entry) => entry.sandboxId)).toEqual(['sbx_1', 'sbx_2', 'sbx_3'])
  })

  it('maps Runtime states and fields into getInfo', async () => {
    const sandbox = await provider().sandbox.create({ timeout: 60_000 })
    h.state.states.set('sbx_new', 'paused')
    const info = await sandbox.getInfo()

    expect(info).toMatchObject({
      id: 'sbx_new',
      provider: 'runtime',
      status: 'stopped',
      timeout: 60_000,
      // Runtime's 4 GB and 10 GB (10^9 bytes) in MiB.
      metadata: { state: 'paused', vcpu: 2, memoryMiB: 3815, diskMiB: 9537 },
    })
    expect(info.createdAt.toISOString()).toBe('2026-09-25T00:00:00.000Z')

    h.state.states.set('sbx_new', 'starting')
    expect((await sandbox.getInfo()).status).toBe('running')
  })

  it('reports the lifetime Runtime was given, rounded up to whole seconds', async () => {
    const sandbox = await provider().sandbox.create({ timeout: 1_500 })
    const [body] = calls('sandboxes.create')[0].args as [{ deleteAfterSeconds?: number }]
    expect(body.deleteAfterSeconds).toBe(2)
    expect((await sandbox.getInfo()).timeout).toBe(2_000)
  })

  it('reads the lifetime of a sandbox reached by getById from its deleteAt', async () => {
    const sandbox = await provider().sandbox.getById('sbx_live')
    expect((await sandbox!.getInfo()).timeout).toBe(1_800_000)
  })
})

describe('lifetime', () => {
  it('declares an unbounded lifetime with a 30-minute default', () => {
    expect(provider().instances.lifetime).toEqual({ unbounded: true, defaultMs: 1_800_000, extendable: true })
  })

  it('sends a long timeout as deleteAfterSeconds, and one past ten years as 0 (kept until deleted)', async () => {
    await provider().sandbox.create({ timeout: 72 * 3_600_000 })
    await provider().sandbox.create({ timeout: 11 * 365 * 86_400_000 })
    const bodies = calls('sandboxes.create').map((call) => call.args[0] as { deleteAfterSeconds?: number })
    expect(bodies.map((b) => b.deleteAfterSeconds)).toEqual([259_200, 0])
  })

  it('reports 0 as the lifetime of a sandbox kept until deleted', async () => {
    h.state.undated.add('sbx_kept')
    const sandbox = await provider().sandbox.getById('sbx_kept')
    expect((await sandbox!.getInfo()).timeout).toBe(0)
  })

  it('pauses and resumes with memory kept', async () => {
    const p = provider()
    expect(p.instances.pause).toEqual({ memory: true })
    const sandbox = await p.sandbox.create()
    await sandbox.pause!()
    await sandbox.resume!()
    expect(calls('pause').map((c) => c.args)).toEqual([['sbx_new']])
    expect(calls('resume').map((c) => c.args)).toEqual([['sbx_new']])
  })

  it('moves the current deleteAt ms later in whole seconds, and takes the end off past ten years', async () => {
    // deleteAt is 00:30; at 00:10 there are 20 minutes left.
    vi.useFakeTimers({ now: Date.parse('2026-09-25T00:10:00.000Z'), toFake: ['Date'] })
    try {
      const sandbox = await provider().sandbox.create({ timeout: 60_000 })
      await sandbox.extendLifetime!(1_500)
      // Shorter than the time left: still added, never shortened.
      await sandbox.extendLifetime!(60_000)
      await sandbox.extendLifetime!(20 * 365 * 86_400_000)
      expect(calls('refresh').length).toBeGreaterThanOrEqual(3)
      expect(calls('update').map((call) => call.args)).toEqual([
        ['sbx_new', { deleteAfterSeconds: 1_202 }],
        ['sbx_new', { deleteAfterSeconds: 1_260 }],
        ['sbx_new', { deleteAfterSeconds: 0 }],
      ])
      // getInfo then reads the renewed lifetime from deleteAt, not the create timeout.
      expect((await sandbox.getInfo()).timeout).toBe(1_800_000)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports deleteAt as getExpiresAt, null when kept until deleted, and extend sends what is left plus ms', async () => {
    vi.useFakeTimers({ now: Date.parse('2026-09-25T00:10:00.000Z'), toFake: ['Date'] })
    try {
      const sandbox = await provider().sandbox.create()
      const expires = await sandbox.getExpiresAt!()
      expect(expires).toEqual(new Date('2026-09-25T00:30:00.000Z'))
      await sandbox.extendLifetime!(60_000)
      const sent = (calls('update').at(-1)!.args[1] as { deleteAfterSeconds: number }).deleteAfterSeconds
      expect(Date.now() + sent * 1000).toBe(expires!.getTime() + 60_000)
    } finally {
      vi.useRealTimers()
    }
    h.state.undated.add('sbx_kept')
    const kept = await provider().sandbox.getById('sbx_kept')
    expect(await kept!.getExpiresAt!()).toBeNull()
  })

  it('leaves a sandbox kept until deleted without an end', async () => {
    h.state.undated.add('sbx_kept')
    const sandbox = await provider().sandbox.getById('sbx_kept')
    await sandbox!.extendLifetime!(60_000)
    expect(calls('update')).toHaveLength(0)
  })

  it('rejects a non-positive extension', async () => {
    const sandbox = await provider().sandbox.create()
    await expect(sandbox.extendLifetime!(0)).rejects.toThrow(/positive/)
    expect(calls('update')).toHaveLength(0)
  })
})

describe('getUrl', () => {
  it('returns a private preview link that carries its token', async () => {
    const sandbox = await provider({ previewTtlSeconds: 3600 }).sandbox.create()
    const url = await sandbox.getUrl({ port: 3000 })

    expect(url).toBe('https://3000-sbx_new.runtimehost.com/?runtime_preview_token=tok')
    expect(calls('previews.create')[0].args).toEqual([
      3000,
      { visibility: 'private', ttlSeconds: 3600 },
    ])
  })

  it('rewrites the scheme for another protocol', async () => {
    const sandbox = await provider().sandbox.create()
    expect(await sandbox.getUrl({ port: 8080, protocol: 'wss' })).toBe(
      'wss://8080-sbx_new.runtimehost.com/?runtime_preview_token=tok',
    )
  })

  it('shares a public preview when configured to', async () => {
    const sandbox = await provider({ previewVisibility: 'public' }).sandbox.create()
    expect(await sandbox.getUrl({ port: 3000 })).toBe('https://3000-sbx_new.runtimehost.com/')
    expect(calls('previews.create')[0].args).toEqual([3000, { visibility: 'public' }])
  })

  it('rejects an invalid port', async () => {
    const sandbox = await provider().sandbox.create()
    await expect(sandbox.getUrl({ port: 70_000 })).rejects.toThrow(/Invalid port/)
    expect(calls('previews.create')).toHaveLength(0)
  })
})

describe('filesystem', () => {
  it('uses Runtime file calls', async () => {
    const sandbox = await provider().sandbox.create()

    await sandbox.filesystem.writeFile('/tmp/a.txt', 'hello')
    expect(await sandbox.filesystem.readFile('/tmp/a.txt')).toBe('content')
    await sandbox.filesystem.mkdir('/tmp/deep/dir')
    expect(await sandbox.filesystem.exists('/tmp/there')).toBe(true)
    expect(await sandbox.filesystem.exists('/tmp/absent')).toBe(false)
    await sandbox.filesystem.remove('/tmp/dir')

    expect(calls('files.write')[0].args).toEqual(['/tmp/a.txt', 'hello'])
    expect(calls('files.mkdir')[0].args).toEqual(['/tmp/deep/dir', { parents: true }])
    expect(calls('files.remove')[0].args).toEqual(['/tmp/dir', { recursive: true }])
    expect(calls('exec')).toHaveLength(0)
  })

  it('maps directory entries', async () => {
    const sandbox = await provider().sandbox.create()
    const entries = await sandbox.filesystem.readdir('/tmp')
    expect(entries.map(({ name, type, size }) => ({ name, type, size }))).toEqual([
      { name: 'a.txt', type: 'file', size: 3 },
      { name: 'sub', type: 'directory', size: 0 },
      { name: 'link', type: 'file', size: 4 },
    ])
    expect(entries[0].modified).toEqual(new Date('2026-09-25T00:00:00.000Z'))
    expect(calls('files.list')[0].args).toEqual([{ path: '/tmp', depth: 1 }])
  })

  it('throws when a file is missing', async () => {
    const sandbox = await provider().sandbox.create()
    await expect(sandbox.filesystem.readFile('/nonexistent/file.txt')).rejects.toThrow(
      /No such file/,
    )
  })
})

describe('snapshots', () => {
  it('snapshots a sandbox with its name and metadata as labels', async () => {
    const snapshot = await provider().snapshot!.create('sbx_live', {
      name: 'base',
      metadata: { step: 'three' },
    })

    // One call: the snapshot, with no read of the sandbox before it.
    expect(calls('sandboxes.snapshot').map((call) => call.args)).toEqual([
      ['sbx_live', { name: 'base', labels: { step: 'three' } }],
    ])
    expect(calls('sandboxes.get')).toHaveLength(0)
    expect(snapshot).toMatchObject({
      id: 'snp_1',
      provider: 'runtime',
      metadata: { name: 'base', state: 'making', sourceSandboxId: 'sbx_live' },
    })
  })

  it('lists snapshots filtered by sandbox', async () => {
    const snapshots = await provider().snapshot!.list({ sandboxId: 'sbx_1', limit: 5 })
    expect(calls('snapshots.list')[0].args).toEqual([{ sandbox: 'sbx_1', limit: 5 }])
    expect(snapshots.map((snapshot) => snapshot.id)).toEqual(['snp_a'])
  })

  it('lists every snapshot when no limit is given, past 10,000', async () => {
    h.state.extraSnapshots = 10_000
    const snapshots = await provider().snapshot!.list()
    expect(snapshots).toHaveLength(10_001)
    expect(calls('snapshots.list')[0].args).toEqual([{}])
  })

  it('treats deleting a missing snapshot as done', async () => {
    h.state.snapshotDeleteMissing = true
    await expect(provider().snapshot!.delete('snp_gone')).resolves.toBeUndefined()
  })
})
