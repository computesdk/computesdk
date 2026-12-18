import { describe, expect, it, vi } from 'vitest'
import { runProviderTestSuite } from '@computesdk/test-utils'
import { CubicleApiError, CubicleCommandError, type BoxInfo, type Command, type CreatedPreview, type Snapshot } from '@cubicle-hq/sdk'
import {
  cubicle,
  cubicleCommandLimit,
  cubicleMetadata,
} from '../index'

const runLive = Boolean(process.env.CUBICLE_API_KEY)

runProviderTestSuite({
  name: 'cubicle',
  provider: cubicle({}),
  supportsFilesystem: true,
  supportsGetUrl: true,
  ports: [3000, 8080],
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
  const previewsCreate = vi.fn(async (port: number): Promise<CreatedPreview> => {
    previewSeq += 1
    return {
      port,
      url: 'https://0123456789abcdef0123456789abcdef.cubiclebox.sh',
      token: `cbp_token_${previewSeq}`,
      browserUrl: `https://0123456789abcdef0123456789abcdef.cubiclebox.sh/_cubicle/access#cbp_token_${previewSeq}`,
      createdAt: '2026-12-18T12:00:00.000Z',
      expiresAt: null,
    }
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
      stdout: vi.fn(async function* () {
        yield new TextEncoder().encode('chunk-1 ')
        yield new TextEncoder().encode('chunk-2')
      }),
      stderr: vi.fn(async function* () {
        yield new TextEncoder().encode('warn-1')
      }),
    },
    files: {
      read: filesRead,
      write: filesWrite,
      list: filesList,
      getInfo: filesGetInfo,
      remove: filesRemove,
    },
    previews: {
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
      filesRead,
      filesWrite,
      filesGetInfo,
      filesRemove,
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
  it('maps create sizeClass, snapshotId restore, pause/resume, and snapshots', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle({ apiKey: 'cbk_test', __client: client } as never)

    const sb = await provider.instances.create({
      sizeClass: 'xl',
      envs: { FOO: 'bar' },
      metadata: { 'valid-key': 'ok', 'bad key!': 'ignored' },
    })
    expect(spies.boxesCreate).toHaveBeenCalledWith(
      expect.objectContaining({ size: 'large', labels: { 'valid-key': 'ok' } }),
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

    // Snapshots create with memory enabled.
    const snap = await provider.snapshot!.create(sb.sandboxId, { name: 'checkpoint' })
    expect(snap.id).toBe('snap-1')
    expect(spies.boxesSnapshot).toHaveBeenCalledWith('box-1', 'checkpoint', { includeMemory: true })
  })

  it('streams stdout and stderr chunks natively via streamCommand', async () => {
    const { client } = makeMockClient()
    const provider = cubicle({ apiKey: 'cbk_test', __client: client } as never)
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
  })

  it('returns exitCode 124 on CubicleCommandError timeout', async () => {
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
    const provider = cubicle({ apiKey: 'cbk_test', __client: client } as never)
    const sb = await provider.instances.create()

    const res = await sb.runCommand('sleep 10', { timeout: 2000 })
    expect(res.exitCode).toBe(124)
  })

  it('caches preview URLs per port, rotates on newToken, and rejects public: true', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle({ apiKey: 'cbk_test', __client: client } as never)
    const sb = await provider.instances.create()

    const url1 = await sb.getUrl({ port: 3000 })
    const url2 = await sb.getUrl({ port: 3000 })
    expect(url1).toBe(url2)
    expect(url1).toContain('#cbp_token_1')
    expect(spies.previewsCreate).toHaveBeenCalledTimes(1)

    const rotated = await sb.getUrl({ port: 3000, newToken: true })
    expect(rotated).toContain('#cbp_token_2')
    expect(spies.previewsCreate).toHaveBeenCalledTimes(2)

    const wss = await sb.getUrl({ port: 3000, protocol: 'wss' })
    expect(wss).toBe('wss://0123456789abcdef0123456789abcdef.cubiclebox.sh/')

    await expect(sb.getUrl({ port: 3000, public: true })).rejects.toThrow(/authenticated/i)
  })

  it('uses native filesystem operations and falls back to rm -rf for non-empty directories', async () => {
    const { client, spies } = makeMockClient()
    const provider = cubicle({ apiKey: 'cbk_test', __client: client } as never)
    const sb = await provider.instances.create()

    await sb.filesystem.writeFile('/tmp/a.txt', 'hello world')
    expect(await sb.filesystem.readFile('/tmp/a.txt')).toBe('hello world')
    expect(await sb.filesystem.readdir('/tmp')).toEqual([
      expect.objectContaining({ name: 'sub', type: 'directory' }),
      expect.objectContaining({ name: 'a.txt', type: 'file', size: 11 }),
    ])

    spies.filesGetInfo.mockRejectedValueOnce(
      new CubicleApiError(404, 'not_found', 'missing', undefined, {}, undefined),
    )
    expect(await sb.filesystem.exists('/tmp/nope')).toBe(false)

    spies.filesRemove.mockRejectedValueOnce(
      new CubicleApiError(409, 'conflict', 'directory not empty', undefined, { errno: 'ENOTEMPTY' }, undefined),
    )
    await sb.filesystem.remove('/tmp/sub')
    expect(spies.exec).toHaveBeenCalledWith(['rm', '-rf', '--', '/tmp/sub'])
  })
})
