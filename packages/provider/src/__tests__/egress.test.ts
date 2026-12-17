import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineProvider } from '../factory.js'
import { EGRESS_SHIM_DIR } from '../egress.js'
import type { CommandResult, FileEntry, SandboxInfo } from '../types/index.js'

const { daemonSeedScriptCommand, egressShimScript } = vi.hoisted(() => ({
  daemonSeedScriptCommand: vi.fn(),
  egressShimScript: vi.fn(() => '// shim source'),
}))

vi.mock('daemond', () => ({
  daemonSeedScriptCommand,
  egressShimScript,
  parseSeedInvocationOutput: (raw: string) =>
    JSON.parse(raw.trim().split('\n').filter(Boolean).pop()!),
}))

afterEach(() => {
  vi.resetAllMocks()
  egressShimScript.mockImplementation(() => '// shim source')
})

type JobState = {
  jobId: string
  pid: number
  stdout: string
  stderr: string
  status: 'running' | 'exited'
  exitCode: number | null
  signal: string | null
}

type FakeState = {
  job: JobState
  filesystem?: {
    written: Map<string, string>
    failOn?: string
  }
}

function makeMethods(state: FakeState) {
  const jobSnapshot = () => ({
    jobId: state.job.jobId,
    pid: state.job.pid,
    status: state.job.status,
    exitCode: state.job.exitCode,
    signal: state.job.signal,
    stdout: state.job.stdout,
    stderr: state.job.stderr,
    combined: state.job.stdout + state.job.stderr,
    truncated: false,
    stdoutBytes: Buffer.byteLength(state.job.stdout),
    stderrBytes: Buffer.byteLength(state.job.stderr),
  })

  const respond = (cmd: Record<string, unknown>): CommandResult => ({
    stdout: JSON.stringify({
      token: 'tok',
      requestId: 'req',
      daemon: { reused: false, pid: 1, sseUrl: 'http://127.0.0.1:38989/events?token=tok' },
      command: cmd,
    }),
    stderr: '',
    exitCode: 0,
    durationMs: 1,
  })

  const filesystem = state.filesystem
    ? (() => {
        const fsState = state.filesystem!
        const maybeFail = (path: string) => {
          if (fsState.failOn && path.includes(fsState.failOn)) {
            throw new Error('write denied')
          }
        }
        return {
          readFile: vi.fn(async (_s: unknown, path: string) => {
            if (path.startsWith('/proc/')) return 'node\0/tmp/computesdk-egress/abc/egress-shim.js\0'
            const content = fsState.written.get(path)
            if (content === undefined) throw new Error('ENOENT')
            return content
          }),
          writeFile: vi.fn(async (_s: unknown, path: string, content: string) => {
            maybeFail(path)
            fsState.written.set(path, content)
          }),
          mkdir: vi.fn(async () => {}),
          readdir: vi.fn(async () => [] as FileEntry[]),
          exists: vi.fn(async () => false),
          remove: vi.fn(async () => {}),
        }
      })()
    : undefined

  return {
    create: vi.fn().mockResolvedValue({
      sandbox: { id: 'test-egress', status: 'running' },
      sandboxId: 'test-egress',
    }),
    getById: vi.fn().mockResolvedValue(null),
    list: vi.fn().mockResolvedValue([]),
    destroy: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn(async (_sandbox: unknown, command: string): Promise<CommandResult> => {
      const payload = JSON.parse(command)
      if (typeof payload.status === 'string') {
        return respond(jobSnapshot())
      }
      if (payload.detach === true) {
        return respond(jobSnapshot())
      }
      return respond({ exitCode: 0, signal: null, stdout: '', stderr: '', combined: '' })
    }),
    getInfo: vi.fn().mockResolvedValue({
      id: 'test-egress',
      provider: 'mock',
      status: 'running',
      createdAt: new Date(),
      timeout: 300000,
    } as SandboxInfo),
    getUrl: async () => { throw new Error('port not exposed') },
    filesystem,
  }
}

function freshJob(): JobState {
  return {
    jobId: 'job-egress',
    pid: 42,
    stdout:
      'EGRESS_READY {"port":43111,"caCertPath":"/tmp/computesdk-egress/abc/ca.pem","caBundlePath":"/tmp/computesdk-egress/abc/ca-bundle.pem","pid":4321}\n',
    stderr: '',
    status: 'running',
    exitCode: null,
    signal: null,
  }
}

const EGRESS = {
  injectorUrl: 'https://platform.example.com/api/ci/cred-proxy',
  injectorToken: 'run-token-1',
  credentialedHosts: ['api.openai.com', '*.github.com'],
}

function makeSandbox(state: FakeState, withFilesystem = true) {
  const methods = makeMethods(state)
  daemonSeedScriptCommand.mockImplementation((_config: unknown, payload: unknown) =>
    typeof payload === 'string' ? payload : JSON.stringify(payload)
  )
  const provider = defineProvider({ name: 'mock', methods: { sandbox: methods } })({ apiKey: 'k', processRuntime: 'daemond' })
  return { methods, provider, withFilesystem }
}

describe('automatic create cleanup', () => {
  it.each([
    { kind: 'new', options: {}, result: { instance: {}, instanceId: 'box' }, deletes: 1 },
    { kind: 'replay', options: {}, result: { instance: {}, instanceId: 'box', cleanupOnFailure: false }, deletes: 0 },
    { kind: 'legacy replay', options: {}, result: { sandbox: {}, sandboxId: 'box', cleanupOnFailure: false }, deletes: 0 },
    { kind: 'attach', options: { instanceId: 'box' }, result: { instance: {}, instanceId: 'box' }, deletes: 0 },
    { kind: 'legacy attach', options: { sandboxId: 'box' }, result: { sandbox: {}, sandboxId: 'box' }, deletes: 0 },
  ])('handles a late $kind result after cancellation', async ({ options, result, deletes }) => {
    const { provider, methods } = makeSandbox({ job: freshJob() })
    const controller = new AbortController()
    let finish!: () => void
    methods.create.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve(result) }))
    const pending = provider.instances.create({ ...options, signal: controller.signal })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(methods.destroy).not.toHaveBeenCalled()
    finish()
    await new Promise(resolve => setImmediate(resolve))
    expect(methods.destroy).toHaveBeenCalledTimes(deletes)
    if (deletes) expect(methods.destroy).toHaveBeenCalledWith(expect.anything(), 'box')
  })

  it('either delivers a new instance or cleans it up once if cancellation races delivery', async () => {
    // Resolve first, then move cancellation across the promise reactions that
    // normalize the provider result, win the race and deliver the handle.
    for (let offset = 0; offset < 10; offset++) {
      const { provider, methods } = makeSandbox({ job: freshJob() })
      const controller = new AbortController()
      methods.create.mockImplementationOnce(async () => {
        let remaining = offset
        const tick = () => remaining-- === 0 ? controller.abort() : queueMicrotask(tick)
        queueMicrotask(tick)
        return { instance: {}, instanceId: 'new-box' }
      })
      const delivered = await provider.instances.create({ signal: controller.signal }).then(
        () => true,
        error => { expect(error.name).toBe('AbortError'); return false },
      )
      await new Promise(resolve => setImmediate(resolve))
      expect(methods.destroy).toHaveBeenCalledTimes(delivered ? 0 : 1)
    }
  })

  it('does not reissue a cancelled create while a volume detaches', async () => {
    vi.useFakeTimers()
    try {
      const { provider, methods } = makeSandbox({ job: freshJob() })
      methods.create.mockRejectedValueOnce(new Error('volume still attached'))
      const controller = new AbortController()
      const pending = provider.instances.create({
        volumes: [{ volume: 'data', mountPath: '/data' }],
        signal: controller.signal,
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(1)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      expect(vi.getTimerCount()).toBe(0)
      await vi.runAllTimersAsync()
      expect(methods.create).toHaveBeenCalledTimes(1)
      expect(methods.destroy).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a replay if router setup fails without an explicit instance ID', async () => {
    const { provider, methods } = makeSandbox({
      job: { ...freshJob(), stdout: 'EGRESS_ERROR {"message":"boom"}\n' },
      filesystem: { written: new Map<string, string>() },
    })
    methods.create.mockResolvedValueOnce({ instance: {}, instanceId: 'box', cleanupOnFailure: false })
    await expect(provider.instances.create({ egress: EGRESS })).rejects.toThrow(/router failed to start/)
    expect(methods.destroy).not.toHaveBeenCalled()
  })

  it('returns a replay with a signal and still honors explicit destroy', async () => {
    const { provider, methods } = makeSandbox({ job: freshJob() })
    methods.create.mockResolvedValueOnce({ sandbox: {}, sandboxId: 'box', cleanupOnFailure: false })
    const controller = new AbortController()
    const instance = await provider.sandbox.create({ signal: controller.signal })
    controller.abort()
    expect(methods.destroy).not.toHaveBeenCalled()
    await instance.destroy()
    expect(methods.destroy).toHaveBeenCalledTimes(1)
    expect(methods.destroy).toHaveBeenCalledWith(expect.anything(), 'box')
  })
})

describe('egress router setup', () => {
  it('writes shim + config, starts the router, and exposes sandbox.egress', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { provider } = makeSandbox(state)

    const sandbox = await provider.sandbox.create({ egress: EGRESS })

    expect(sandbox.egress).toEqual({
      proxyUrl: 'http://127.0.0.1:43111',
      caCertPath: '/tmp/computesdk-egress/abc/ca.pem',
      caBundlePath: '/tmp/computesdk-egress/abc/ca-bundle.pem',
      port: 43111,
      pid: 4321,
      processJobId: 'job-egress',
    })

    const written = state.filesystem.written
    const shimPath = [...written.keys()].find((p) => p.endsWith('/egress-shim.js'))
    expect(shimPath).toMatch(new RegExp(`^${EGRESS_SHIM_DIR}/[0-9a-f]+/egress-shim\\.js$`))
    expect(written.get(shimPath!)).toBe('// shim source')
    const config = JSON.parse(written.get(`${shimPath!.replace('egress-shim.js', 'config.json')}`) ?? '{}')
    expect(config).toEqual({
      injectorUrl: EGRESS.injectorUrl,
      injectorToken: EGRESS.injectorToken,
      credentialedHosts: EGRESS.credentialedHosts,
      mode: 'passthrough',
      port: 0,
    })
    // Pointer for reconnects lands at the shared path.
    expect(JSON.parse(written.get(`${EGRESS_SHIM_DIR}/current.json`) ?? '{}')).toEqual(sandbox.egress)

    // Router started through startProcess → bootstrap + detached exec.
    const execPayloads = daemonSeedScriptCommand.mock.calls
      .map(([, payload]) => payload as { detach?: boolean; args?: string[] })
      .filter((p) => p.detach === true)
    expect(execPayloads).toHaveLength(1)
    expect(execPayloads[0].args?.[1]).toContain('egress-shim.js')
    expect(execPayloads[0].args?.[1]).toContain('config.json')
  })

  it('destroys the sandbox when router setup fails', async () => {
    const state = {
      job: { ...freshJob(), stdout: 'EGRESS_ERROR {"message":"openssl binary not found"}\n' },
      filesystem: { written: new Map<string, string>() },
    }
    const { methods, provider } = makeSandbox(state)
    await expect(provider.sandbox.create({ egress: EGRESS })).rejects.toThrow(/router failed to start/)
    expect(methods.destroy).toHaveBeenCalledWith(expect.anything(), 'test-egress')
  })

  it('destroys the sandbox when the signal aborts during router setup', async () => {
    const controller = new AbortController()
    const state = {
      job: { ...freshJob(), stdout: '' },
      filesystem: { written: new Map<string, string>() },
    }
    const { methods, provider } = makeSandbox(state)
    const pending = provider.sandbox.create({ egress: EGRESS, signal: controller.signal })
    setTimeout(() => {
      state.job.stdout = 'EGRESS_READY {"port":43111,"caCertPath":"/tmp/c/ca.pem"}\n'
      controller.abort()
    }, 10)
    await expect(pending).rejects.toThrow()
    expect(methods.destroy).toHaveBeenCalledWith(expect.anything(), 'test-egress')
  })

  it('does not destroy an attached sandbox when router setup fails', async () => {
    const state = {
      job: { ...freshJob(), stdout: 'EGRESS_ERROR {"message":"boom"}\n' },
      filesystem: { written: new Map<string, string>() },
    }
    const { methods, provider } = makeSandbox(state)
    await expect(
      provider.sandbox.create({ egress: EGRESS, sandboxId: 'existing-vm' } as never)
    ).rejects.toThrow(/router failed to start/)
    expect(methods.destroy).not.toHaveBeenCalled()
  })

  it('rejects a non-loopback http injectorUrl before touching the sandbox', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { provider } = makeSandbox(state)
    await expect(
      provider.sandbox.create({ egress: { ...EGRESS, injectorUrl: 'http://injector.example.com/api' } })
    ).rejects.toThrow(/injectorUrl must be https/)
    // Loopback http stays allowed for local testing.
    const ok = await provider.sandbox.create({ egress: { ...EGRESS, injectorUrl: 'http://127.0.0.1:9000/api' } })
    expect(ok.egress?.port).toBe(43111)
  })

  it('reattaches router info on getById via the pointer file', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { methods, provider } = makeSandbox(state)
    methods.getById.mockResolvedValue({ sandbox: { id: 'test-egress' }, sandboxId: 'test-egress' })
    state.filesystem.written.set(
      `${EGRESS_SHIM_DIR}/current.json`,
      JSON.stringify({
        proxyUrl: 'http://127.0.0.1:43111',
        caCertPath: '/tmp/computesdk-egress/abc/ca.pem',
        port: 43111,
        pid: 4321,
        processJobId: 'job-egress',
      })
    )
    const sandbox = await provider.sandbox.getById('test-egress')
    expect(sandbox?.egress?.proxyUrl).toBe('http://127.0.0.1:43111')
  })

  it('drops stale pointers whose router process is gone', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { methods, provider } = makeSandbox(state)
    methods.getById.mockResolvedValue({ sandbox: { id: 'test-egress' }, sandboxId: 'test-egress' })
    state.filesystem.written.set(
      `${EGRESS_SHIM_DIR}/current.json`,
      JSON.stringify({
        proxyUrl: 'http://127.0.0.1:43111',
        caCertPath: '/tmp/computesdk-egress/abc/ca.pem',
        port: 43111,
        pid: 99999,
        processJobId: 'job-egress',
      })
    )
    // /proc reads fail — router is dead.
    const filesystem = methods.filesystem!
    filesystem.readFile.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith('/proc/')) throw new Error('ENOENT')
      const content = state.filesystem.written.get(path)
      if (content === undefined) throw new Error('ENOENT')
      return content
    })
    const sandbox = await provider.sandbox.getById('test-egress')
    expect(sandbox?.egress).toBeUndefined()
  })

  it('rejects pointers whose pid was reused by an unrelated process', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { methods, provider } = makeSandbox(state)
    methods.getById.mockResolvedValue({ sandbox: { id: 'test-egress' }, sandboxId: 'test-egress' })
    state.filesystem.written.set(
      `${EGRESS_SHIM_DIR}/current.json`,
      JSON.stringify({
        proxyUrl: 'http://127.0.0.1:43111',
        caCertPath: '/tmp/computesdk-egress/abc/ca.pem',
        port: 43111,
        pid: 4321,
        processJobId: 'job-egress',
      })
    )
    const filesystem = methods.filesystem!
    filesystem.readFile.mockImplementation(async (_s: unknown, path: string) => {
      if (path.startsWith('/proc/')) return 'sleep\x001000\x00' // pid recycled
      const content = state.filesystem.written.get(path)
      if (content === undefined) throw new Error('ENOENT')
      return content
    })
    const sandbox = await provider.sandbox.getById('test-egress')
    expect(sandbox?.egress).toBeUndefined()
  })

  it('leaves egress unset on getById when no router ran', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { methods, provider } = makeSandbox(state)
    methods.getById.mockResolvedValue({ sandbox: { id: 'plain' }, sandboxId: 'plain' })
    const sandbox = await provider.sandbox.getById('plain')
    expect(sandbox?.egress).toBeUndefined()
  })

  it('leaves sandbox.egress unset without the option', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { provider } = makeSandbox(state)
    const sandbox = await provider.sandbox.create()
    expect(sandbox.egress).toBeUndefined()
    expect(state.filesystem.written.size).toBe(0)
  })

  it('surfaces a router startup failure reported by the shim', async () => {
    const state = {
      job: { ...freshJob(), stdout: 'EGRESS_ERROR {"message":"openssl binary not found"}\n' },
      filesystem: { written: new Map<string, string>() },
    }
    const { provider } = makeSandbox(state)
    await expect(provider.sandbox.create({ egress: EGRESS })).rejects.toThrow(
      /egress: router failed to start: openssl binary not found/
    )
  })

  it('surfaces a shim that exits before becoming ready', async () => {
    const state = {
      job: { ...freshJob(), stdout: '', stderr: 'config is invalid', status: 'exited' as const, exitCode: 1 },
      filesystem: { written: new Map<string, string>() },
    }
    const { provider } = makeSandbox(state)
    await expect(provider.sandbox.create({ egress: EGRESS })).rejects.toThrow(
      /egress: router exited before becoming ready — config is invalid/
    )
  })

  it('wraps filesystem unsupported errors with the egress prefix', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>(), failOn: 'egress-shim.js' } }
    const { provider } = makeSandbox(state)
    await expect(provider.sandbox.create({ egress: EGRESS })).rejects.toThrow(
      /egress: provider "mock" cannot host the egress router — write denied/
    )
  })

  it('rejects invalid options before touching the sandbox', async () => {
    const state = { job: freshJob(), filesystem: { written: new Map<string, string>() } }
    const { provider } = makeSandbox(state)
    await expect(
      provider.sandbox.create({ egress: { ...EGRESS, credentialedHosts: [] } })
    ).rejects.toThrow(/egress: credentialedHosts must be a non-empty array/)
    await expect(
      provider.sandbox.create({ egress: { ...EGRESS, injectorUrl: 'ftp://x' } })
    ).rejects.toThrow(/egress: injectorUrl must be an http\(s\) URL/)
    expect(state.filesystem.written.size).toBe(0)
  })
})
