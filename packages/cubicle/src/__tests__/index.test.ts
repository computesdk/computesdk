import { describe, expect, it, vi } from 'vitest'
import { runProviderTestSuite } from '@computesdk/test-utils'
import {
  CubicleApiError,
  CubicleCommandError,
  type BoxInfo,
  type Command,
  type CreatedPreview,
  type Preview,
  type Snapshot,
} from '@cubicle-hq/sdk'
import {
  cubicle,
  cubicleCommandLimit,
  cubicleMetadata,
  type CubicleConfig,
} from '../index'

const TEST_CLIENT_SYMBOL = Symbol.for('@computesdk/cubicle/test-client')
const runLive = Boolean(process.env.CUBICLE_API_KEY)

function mockConfig(client: unknown): CubicleConfig {
  const cfg: CubicleConfig = { apiKey: 'cbk_test' }
  ;(cfg as Record<symbol, unknown>)[TEST_CLIENT_SYMBOL] = client
  return cfg
}

runProviderTestSuite({
  name: 'cubicle',
  provider: cubicle({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  ports: [3000],
  supportsStreaming: true,
  expectProcessRuntime: { streaming: 'native' },
  supportsPauseResume: true,
  supportsSnapshots: true,
  skipIntegration: !runLive,
})

function makeBoxInfo(overrides: Partial<BoxInfo> = {}): BoxInfo {
  return {
    id: 'box-1',
    name: 'box-1',
    createdBy: { id: 'u1', identity: 'org/api' },
    org: { id: 'o1', name: 'acme' },
    size: 'small',
    baseImage: 'debian-desktop',
    environment: null,
    labels: {},
    state: 'running',
    memorySaved: false,
    failure: null,
    pauseAt: null,
    expiresAt: null,
    pauseOnIdleSeconds: null,
    lastActivityAt: null,
    sourceSnapshotId: null,
    createdAt: '2026-12-18T12:00:00.000Z',
    ssh: { user: 'cubicle', host: null, command: null, hostname: null, hostKey: null },
    forkedFrom: null,
    ...overrides,
  }
}

function makeMockClient() {
  const info = makeBoxInfo()
  let previewSeq = 0
  const activePreviews = new Map<number, Preview>()

  const previewsList = vi.fn(async (): Promise<Preview[]> => [...activePreviews.values()])
  const previewsCreate = vi.fn(async (port: number): Promise<CreatedPreview> => {
    previewSeq += 1
    const created: CreatedPreview = {
      port,
      url: 'https://0123456789abcdef0123456789abcdef.cubiclebox.sh',
      token: `cbp_token_${previewSeq}`,
      browserUrl: `https://0123456789abcdef0123456789abcdef.cubiclebox.sh/_cubicle/access#cbp_token_${previewSeq}`,
      createdAt: '2026-12-18T12:00:00.000Z',
      expiresAt: null,
    }
    activePreviews.set(port, {
      port: created.port,
      url: created.url,
      createdAt: created.createdAt,
      expiresAt: created.expiresAt,
    })
    return created
  })

  const exec = vi.fn(async () => ({
    id: 'cmd-1',
    argv: ['sh', '-c', 'echo hi'],
    cwd: '/home/cubicle',
    state: 'complete' as const,
    exitCode: 0,
    failure: null,
    outputTruncated: false,
    createdBy: { id: 'u1', identity: 'org/api' },
    stdout: 'hi\n',
    stderr: '',
    createdAt: '2026-12-18T12:00:00.000Z',
    startedAt: '2026-12-18T12:00:00.000Z',
    completedAt: '2026-12-18T12:00:00.100Z',
  }))

  const cmdStart = vi.fn(async (): Promise<Command> => ({
    id: 'cmd-stream-1',
    argv: ['sh', '-c', 'echo stream'],
    cwd: '/home/cubicle',
    state: 'running',
    exitCode: null,
    failure: null,
    outputTruncated: false,
    createdBy: { id: 'u1', identity: 'org/api' },
    createdAt: '2026-12-18T12:00:00.000Z',
    startedAt: '2026-12-18T12:00:00.000Z',
    completedAt: null,
  }))

  const cmdWait = vi.fn(async (): Promise<Command> => ({
    id: 'cmd-stream-1',
    argv: ['sh', '-c', 'echo stream'],
    cwd: '/home/cubicle',
    state: 'complete',
    exitCode: 0,
    failure: null,
    outputTruncated: false,
    createdBy: { id: 'u1', identity: 'org/api' },
    createdAt: '2026-12-18T12:00:00.000Z',
    startedAt: '2026-12-18T12:00:00.000Z',
    completedAt: '2026-12-18T12:00:00.200Z',
  }))

  const cmdCancel = vi.fn(async (id: string): Promise<Command> => ({
    id,
    argv: ['sh', '-c', 'echo stream'],
    cwd: '/home/cubicle',
    state: 'cancelled',
    exitCode: null,
    failure: 'cancelled',
    outputTruncated: false,
    createdBy: { id: 'u1', identity: 'org/api' },
    createdAt: '2026-12-18T12:00:00.000Z',
    startedAt: '2026-12-18T12:00:00.000Z',
    completedAt: '2026-12-18T12:00:00.200Z',
  }))

  const cmdStdout = vi.fn(async function* () {
    yield new TextEncoder().encode('chunk-1 ')
    yield new TextEncoder().encode('chunk-2')
  })
  const cmdStderr = vi.fn(async function* () {
    yield new TextEncoder().encode('warn-1')
  })

  const filesRead = vi.fn(async () => 'hello world')
  const filesWrite = vi.fn(async () => ({
    name: 'a.txt',
    path: '/tmp/a.txt',
    type: 'file' as const,
    size: 11,
    mode: '0600',
    modifiedAt: '2026-12-18T12:00:00.000Z',
  }))
  const filesGetInfo = vi.fn(async () => ({
    name: 'a.txt',
    path: '/tmp/a.txt',
    type: 'file' as const,
    size: 11,
    mode: '0600',
    modifiedAt: '2026-12-18T12:00:00.000Z',
  }))
  const filesRemove = vi.fn(async () => undefined)
  const filesList = vi.fn(async function* () {
    yield {
      name: 'sub',
      path: '/tmp/sub',
      type: 'dir' as const,
      size: 4096,
      mode: '0755',
      modifiedAt: '2026-12-18T12:00:00.000Z',
    }
    yield {
      name: 'a.txt',
      path: '/tmp/a.txt',
      type: 'file' as const,
      size: 11,
      mode: '0600',
      modifiedAt: '2026-12-18T12:00:00.000Z',
    }
  })

  const pause = vi.fn(async () => makeBoxInfo({ state: 'paused', memorySaved: true }))
  const start = vi.fn(async () => makeBoxInfo({ state: 'running', memorySaved: false }))
  const boxInfo = vi.fn(async () => info)

  const boxObj = {
    id: info.id,
    current: info,
    info: boxInfo,
    pause,
    start,
    exec,
    commands: {
      start: cmdStart,
      wait: cmdWait,
      cancel: cmdCancel,
      stdout: cmdStdout,
      stderr: cmdStderr,
    },
    files: {
      read: filesRead,
      write: filesWrite,
      list: filesList,
      getInfo: filesGetInfo,
      remove: filesRemove,
    },
    previews: {
      list: previewsList,
      create: previewsCreate,
    },
  }

  const snapRecord: Snapshot = {
    id: 'snap-1',
    name: 'snap-1',
    box: { id: 'box-1', name: 'box-1' },
    org: { id: 'o1', name: 'acme' },
    state: 'complete',
    failure: null,
    size: 'small',
    baseImage: 'debian-desktop',
    memorySaved: true,
    createdAt: '2026-12-18T12:01:00.000Z',
    completedAt: '2026-12-18T12:01:02.000Z',
  }

  const boxesCreate = vi.fn(async () => boxObj)
  const boxesGet = vi.fn(async () => info)
  const boxesDelete = vi.fn(async () => undefined)
  const boxesSnapshot = vi.fn(async () => snapRecord)
  const snapshotsDelete = vi.fn(async () => undefined)
  const snapshotsList = vi.fn(async function* () {
    yield snapRecord
  })

  const client = {
    boxes: {
      create: boxesCreate,
      get: boxesGet,
      ref: vi.fn(() => boxObj),
      list: vi.fn(async function* () {
        yield info
      }),
      delete: boxesDelete,
      snapshot: boxesSnapshot,
    },
    snapshots: {
      list: snapshotsList,
      delete: snapshotsDelete,
    },
  }

  return {
    client,
    spies: {
      boxesCreate,
      boxesGet,
      boxesDelete,
      boxesSnapshot,
      snapshotsDelete,
      exec,
      cmdStart,
      cmdWait,
      cmdCancel,
      cmdStdout,
      cmdStderr,
      filesRead,
      filesWrite,
      filesGetInfo,
      filesRemove,
      previewsList,
      previewsCreate,
      pause,
      start,
    },
  }
}

describe('cubicle metadata and declarations', () => {
  it('declares lifetime, pause, commandLimit, and snapshot capabilities consistently', () => {
    const provider = cubicle({})
    const meta = cubicleMetadata({})

    expect(provider.sandbox.lifetime).toEqual({ unbounded: true, extendable: false })
    expect(meta.sandbox.lifetime).toEqual(provider.sandbox.lifetime)

    expect(provider.sandbox.pause).toEqual({ memory: true })
    expect(meta.sandbox.pause).toEqual(provider.sandbox.pause)

    expect(provider.sandbox.commandLimit).toEqual(cubicleCommandLimit)
    expect(meta.sandbox.commandLimit).toEqual(provider.sandbox.commandLimit)

    expect(provider.snapshot?.capabilities).toEqual({
      scope: 'rootfs',
      memory: true,
      destroysSource: false,
    })
    expect(meta.snapshot?.capabilities).toEqual(provider.snapshot?.capabilities)
  })

  it('maps md/lg/xl/2xl sizeClass to small/default/large/xlarge and rejects unsupported sizes', () => {
    const meta = cubicleMetadata({})

    expect(meta.sizes.resolve('md')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'small' },
      resolved: { vcpus: 2, memoryMiB: 4096, diskMiB: 40_960 },
    })
    expect(meta.sizes.resolve('lg')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'default' },
      resolved: { vcpus: 4, memoryMiB: 8192, diskMiB: 40_960 },
    })
    expect(meta.sizes.resolve('xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'large' },
      resolved: { vcpus: 8, memoryMiB: 16_384, diskMiB: 81_920 },
    })
    expect(meta.sizes.resolve('2xl')).toMatchObject({
      status: 'supported',
      nativeOptions: { size: 'xlarge' },
      resolved: { vcpus: 16, memoryMiB: 32_768, diskMiB: 163_840 },
    })

    expect(meta.sizes.resolve('sm').status).toBe('unsupported')
    expect(meta.sizes.resolve('xs').status).toBe('unsupported')
    expect(meta.sizes.resolve('3xl').status).toBe('unsupported')
    expect(meta.sizes.resolve('md', { snapshotId: 'snap-1' }).status).toBe('unsupported')
    expect(() => meta.sizes.resolve('md', { size: 'large' } as never)).toThrow(/conflict|combine/i)
  })
})

describe('cubicle unit behavior (mocked @cubicle-hq/sdk)', () => {
  it('maps create sizeClass, labels up to 256 chars, snapshotId restore, pause/resume, and snapshots', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle(mockConfig(client))

    const exact256 = 'a'.repeat(256)
    const tooLong257 = 'b'.repeat(257)
    const sb = await provider.instances.create({
      sizeClass: 'xl',
      envs: { FOO: 'bar' },
      metadata: { 'valid-key': exact256, 'too-long': tooLong257, 'bad key!': 'ignored' },
    })
    expect(spies.boxesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ size: 'large', labels: { 'valid-key': exact256 } }),
    )

    // Restoring from snapshot omits default size and baseImage so Cubicle inherits snapshot shape.
    await provider.instances.create({ snapshotId: 'snap-1' })
    expect(spies.boxesCreate).toHaveBeenLastCalledWith({ snapshotId: 'snap-1' })

    // Command inherits creation-time envs and merges per-command env + timeoutSeconds.
    await sb.runCommand('echo hi', { env: { BAZ: '1' }, cwd: '/tmp', timeout: 5500 })
    expect(spies.exec).toHaveBeenCalledWith(['sh', '-c', 'echo hi'], {
      env: { FOO: 'bar', BAZ: '1' },
      cwd: '/tmp',
      timeoutSeconds: 6,
    })

    // Pause preserves memory; resume starts the Box.
    await sb.pause!()
    expect(spies.pause).toHaveBeenCalledWith({ includeMemory: true })
    await sb.resume!()
    expect(spies.start).toHaveBeenCalledTimes(1)

    // Snapshots let the API pick memory by default and respect scope: 'disk'.
    const snap = await provider.snapshot!.create(sb.sandboxId, { name: 'checkpoint' })
    expect(snap.id).toBe('snap-1')
    expect(spies.boxesSnapshot).toHaveBeenCalledWith('box-1', 'checkpoint', {})

    await provider.snapshot!.create(sb.sandboxId, { name: 'disk-only', scope: 'disk' })
    expect(spies.boxesSnapshot).toHaveBeenLastCalledWith('box-1', 'disk-only', {
      includeMemory: false,
    })
  })

  it('detaches background commands via exec instead of 60s-limited commands.start', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle(mockConfig(client))
    const sb = await provider.instances.create({ envs: { PORT: '3000' } })

    const res = await sb.runCommand('node server.js', {
      background: true,
      cwd: '/app',
      timeout: 5000,
    })

    expect(res.exitCode).toBe(0)
    expect(spies.cmdStart).not.toHaveBeenCalled()
    expect(spies.exec).toHaveBeenCalledWith(
      ['sh', '-c', expect.stringContaining('setsid nohup sh -c "$1"'), '_', 'node server.js'],
      { env: { PORT: '3000' }, cwd: '/app' },
    )
  })

  it('streams stdout and stderr chunks natively and aborts/cancels on failure', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle(mockConfig(client))
    const sb = await provider.instances.create()

    const outChunks: string[] = []
    const errChunks: string[] = []
    const res = await sb.runCommand('echo stream', {
      onStdout: (chunk) => outChunks.push(chunk),
      onStderr: (chunk) => errChunks.push(chunk),
    })

    expect(outChunks).toEqual(['chunk-1 ', 'chunk-2'])
    expect(errChunks).toEqual(['warn-1'])
    expect(res.stdout).toBe('chunk-1 chunk-2')
    expect(res.stderr).toBe('warn-1')
    expect(res.exitCode).toBe(0)

    // When wait() rejects, follow streams are aborted (no further callbacks) and command is cancelled.
    let capturedSignal: AbortSignal | undefined
    spies.cmdStdout.mockImplementationOnce(async function* (
      _id?: string,
      opts?: { signal?: AbortSignal },
    ) {
      capturedSignal = opts?.signal
      await new Promise((resolve) => setTimeout(resolve, 20))
      yield new TextEncoder().encode('late-chunk')
    })
    spies.cmdStderr.mockImplementationOnce(async function* () {})
    spies.cmdWait.mockRejectedValueOnce(new Error('wait failed'))

    const lateChunks: string[] = []
    await expect(
      sb.runCommand('slow', { onStdout: (chunk) => lateChunks.push(chunk) }),
    ).rejects.toThrow('wait failed')

    expect(capturedSignal?.aborted).toBe(true)
    expect(spies.cmdCancel).toHaveBeenCalledWith('cmd-stream-1')
    await new Promise((resolve) => setTimeout(resolve, 35))
    expect(lateChunks).toEqual([])
  })

  it('returns exitCode 124 with partial recorded output on foreground timeout', async () => {
    const { client, spies } = makeMockClient()
    spies.exec.mockRejectedValueOnce(
      new CubicleCommandError({
        id: 'cmd-timeout',
        argv: ['sh', '-c', 'sleep 10'],
        cwd: '/home/cubicle',
        state: 'timeout',
        exitCode: null,
        failure: 'timed out',
        outputTruncated: false,
        createdBy: { id: 'u1', identity: 'org/api' },
        createdAt: '2026-12-18T12:00:00.000Z',
        startedAt: '2026-12-18T12:00:00.000Z',
        completedAt: '2026-12-18T12:00:02.000Z',
      }),
    )
    spies.cmdStdout.mockImplementationOnce(async function* () {
      yield new TextEncoder().encode('partial out\n')
    })
    spies.cmdStderr.mockImplementationOnce(async function* () {
      yield new TextEncoder().encode('partial err\n')
    })
    const provider = cubicle(mockConfig(client))
    const sb = await provider.instances.create()

    const res = await sb.runCommand('sleep 10', { timeout: 2000 })
    expect(res.exitCode).toBe(124)
    expect(res.stdout).toBe('partial out\n')
    expect(res.stderr).toBe('partial err\n')
    expect(spies.cmdStdout).toHaveBeenCalledWith('cmd-timeout', { follow: false })
    expect(spies.cmdStderr).toHaveBeenCalledWith('cmd-timeout', { follow: false })
  })

  it('retries once with wake on box_not_running for commands and filesystem calls', async () => {
    const { client, spies } = makeMockClient()
    const notRunning = () =>
      new CubicleApiError(409, 'conflict', 'the Box is not running', 'box_not_running', {}, undefined)

    const provider = cubicle(mockConfig(client))
    const sb = await provider.instances.create()

    // Foreground command retries once with wake: true.
    spies.exec.mockRejectedValueOnce(notRunning())
    const cmdRes = await sb.runCommand('echo wake')
    expect(cmdRes.exitCode).toBe(0)
    expect(spies.exec).toHaveBeenNthCalledWith(2, ['sh', '-c', 'echo wake'], { wake: true })

    // Streaming command retries start once with wake: true.
    spies.cmdStart.mockRejectedValueOnce(notRunning())
    await sb.runCommand('echo stream', { onStdout: () => {} })
    expect(spies.cmdStart).toHaveBeenNthCalledWith(2, ['sh', '-c', 'echo stream'], { wake: true })

    // Filesystem call starts the box and retries once.
    spies.filesRead.mockRejectedValueOnce(notRunning())
    expect(await sb.filesystem.readFile('/tmp/a.txt')).toBe('hello world')
    expect(spies.start).toHaveBeenCalledTimes(1)
    expect(spies.filesRead).toHaveBeenCalledTimes(2)
  })

  it('caches preview URLs, refuses silent rotation on cache miss, rotates on newToken, and rejects ws/wss & public', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle(mockConfig(client))
    const sb = await provider.instances.create()

    const url1 = await sb.getUrl({ port: 3000 })
    const url2 = await sb.getUrl({ port: 3000 })
    expect(url1).toBe(url2)
    expect(url1).toContain('#cbp_token_1')
    expect(spies.previewsList).toHaveBeenCalledTimes(1)
    expect(spies.previewsCreate).toHaveBeenCalledTimes(1)

    // Re-fetched sandbox has an empty preview cache: must refuse silent rotation without newToken: true.
    const refetched = await provider.instances.getById(sb.sandboxId)
    await expect(refetched!.getUrl({ port: 3000 })).rejects.toThrow(/newToken: true/)
    expect(spies.previewsCreate).toHaveBeenCalledTimes(1)

    // Passing newToken: true rotates explicitly.
    const rotated = await refetched!.getUrl({ port: 3000, newToken: true })
    expect(rotated).toContain('#cbp_token_2')
    expect(spies.previewsCreate).toHaveBeenCalledTimes(2)

    await expect(sb.getUrl({ port: 3000, protocol: 'wss' })).rejects.toThrow(/WebSocket/i)
    await expect(sb.getUrl({ port: 3000, protocol: 'ws' })).rejects.toThrow(/WebSocket/i)
    await expect(sb.getUrl({ port: 3000, public: true })).rejects.toThrow(/authenticated/i)
  })

  it('uses native filesystem ops, follows symlinks on ELOOP, and only falls back to rm -rf on ENOTEMPTY', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle(mockConfig(client))
    const sb = await provider.instances.create()

    await sb.filesystem.writeFile('/tmp/a.txt', 'hello world')
    expect(await sb.filesystem.readFile('/tmp/a.txt')).toBe('hello world')
    expect(await sb.filesystem.readdir('/tmp')).toEqual([
      expect.objectContaining({ name: 'sub', type: 'directory' }),
      expect.objectContaining({ name: 'a.txt', type: 'file', size: 11 }),
    ])

    // Symlink read falls back to cat on ELOOP.
    spies.filesRead.mockRejectedValueOnce(
      new CubicleApiError(409, 'conflict', 'symlink', undefined, { errno: 'ELOOP' }, undefined),
    )
    spies.exec.mockResolvedValueOnce({
      id: 'cmd-cat',
      argv: ['cat', '--', '/etc/os-release'],
      cwd: '/home/cubicle',
      state: 'complete',
      exitCode: 0,
      failure: null,
      outputTruncated: false,
      createdBy: { id: 'u1', identity: 'org/api' },
      stdout: 'PRETTY_NAME="Debian"\n',
      stderr: '',
      createdAt: '2026-12-18T12:00:00.000Z',
      startedAt: '2026-12-18T12:00:00.000Z',
      completedAt: '2026-12-18T12:00:00.100Z',
    })
    expect(await sb.filesystem.readFile('/etc/os-release')).toBe('PRETTY_NAME="Debian"\n')
    expect(spies.exec).toHaveBeenLastCalledWith(['cat', '--', '/etc/os-release'], undefined)

    spies.filesGetInfo.mockRejectedValueOnce(
      new CubicleApiError(404, 'not_found', 'missing', undefined, {}, undefined),
    )
    expect(await sb.filesystem.exists('/tmp/nope')).toBe(false)

    // Non-empty directory falls back to rm -rf.
    spies.filesRemove.mockRejectedValueOnce(
      new CubicleApiError(409, 'conflict', 'directory not empty', undefined, { errno: 'ENOTEMPTY' }, undefined),
    )
    await sb.filesystem.remove('/tmp/sub')
    expect(spies.exec).toHaveBeenLastCalledWith(['rm', '-rf', '--', '/tmp/sub'], undefined)

    // Other 409 errors do NOT escalate to rm -rf.
    spies.exec.mockClear()
    spies.filesRemove.mockRejectedValueOnce(
      new CubicleApiError(409, 'conflict', 'busy', undefined, { errno: 'EBUSY' }, undefined),
    )
    await expect(sb.filesystem.remove('/tmp/busy')).rejects.toThrow(/busy/i)
    expect(spies.exec).not.toHaveBeenCalled()
  })
})
