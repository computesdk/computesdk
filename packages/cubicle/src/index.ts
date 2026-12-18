/**
 * @computesdk/cubicle — Cubicle provider for ComputeSDK.
 *
 * Wraps `@cubicle-hq/sdk` to map the ComputeSDK provider interface onto
 * Cubicle's QEMU/KVM microVM Boxes with native command streaming, filesystem
 * operations, memory-preserving pause/resume, and decoupled snapshots.
 *
 * @see https://cubicle.sh
 */

import { randomUUID } from 'node:crypto'

import {
  Cubicle,
  CubicleApiError,
  CubicleCommandError,
  type BoxRef,
  type CreatedPreview,
  type ExecOptions,
  type Snapshot,
} from '@cubicle-hq/sdk'
import { defineProvider, escapeShellArg } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
} from '@computesdk/provider'
import {
  cubicleCommandLimit,
  cubicleLifetime,
  cubiclePauseCapabilities,
  cubicleSizes,
  type CubicleBaseImage,
  type CubicleBoxSize,
  type CubicleConfig,
} from './metadata'

export {
  CUBICLE_SIZE_SHAPES,
  cubicleCommandLimit,
  cubicleMetadata,
  type CubicleBaseImage,
  type CubicleBoxSize,
  type CubicleConfig,
} from './metadata'

const VALID_LABEL_KEY = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}$/

/** Native sandbox handle exposed via `sandbox.getInstance()`. */
export interface CubicleSandbox {
  readonly id: string
  readonly box: BoxRef
  /** Environment variables supplied at creation time, merged into every command. */
  readonly envs: Record<string, string>
  /** Cached previews per port so repeated `getUrl` calls do not rotate tokens. */
  readonly previews: Map<number, CreatedPreview>
}

/** Snapshot record returned by `compute.snapshot.*`. */
export interface CubicleSnapshot {
  id: string
  provider: 'cubicle'
  name: string
  createdAt: Date
  metadata?: Record<string, unknown>
}

type CubicleCreateOptions = CreateInstanceOptions & {
  size?: CubicleBoxSize
  baseImage?: CubicleBaseImage
  includeMemory?: boolean
  pauseOnIdleSeconds?: number | null
  labels?: Record<string, string>
}

type ConfigWithClient = CubicleConfig & { __client?: Cubicle }

function getClient(config: ConfigWithClient): Cubicle {
  if (!config.__client) {
    const apiKey = config.apiKey ?? process.env.CUBICLE_API_KEY ?? process.env.CB_SDK_API_KEY
    if (!apiKey) {
      throw new Error(
        'Missing Cubicle API key.\n\n' +
          'Create a service account key at https://app.cubicle.sh\n' +
          'Then pass it: cubicle({ apiKey: "cbk_..." })\n' +
          'Or set CUBICLE_API_KEY in your environment.',
      )
    }
    const apiUrl = config.apiUrl ?? process.env.CUBICLE_API_URL
    config.__client = new Cubicle({ apiKey, apiUrl, org: config.org })
  }
  return config.__client
}

const isNotFound = (err: unknown) =>
  err instanceof CubicleApiError && (err.status === 404 || err.detail.errno === 'ENOENT')

const isNonEmptyDir = (err: unknown) =>
  err instanceof CubicleApiError &&
  (err.detail.errno === 'ENOTEMPTY' || err.detail.errno === 'EISDIR' || err.status === 409)

async function ignoreNotFound<T>(fn: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (isNotFound(err)) return fallback
    throw err
  }
}

async function collect<T, U>(iter: AsyncIterable<T>, map: (item: T) => U): Promise<U[]> {
  const out: U[] = []
  for await (const item of iter) out.push(map(item))
  return out
}

function toLabels(
  metadata?: Record<string, unknown>,
  explicit?: Record<string, string>,
): Record<string, string> | undefined {
  const labels: Record<string, string> = {}
  for (const [k, v] of Object.entries(metadata ?? {})) {
    if (v == null || !VALID_LABEL_KEY.test(k)) continue
    const str = String(v)
    if (str.length <= 255) labels[k] = str
  }
  Object.assign(labels, explicit)
  return Object.keys(labels).length > 0 ? labels : undefined
}

function toExecParams(
  sandbox: CubicleSandbox,
  command: string,
  options?: RunCommandOptions,
): { argv: string[]; execOptions: ExecOptions } {
  const env = { ...sandbox.envs, ...options?.env }
  const absoluteCwd = options?.cwd?.startsWith('/') ? options.cwd : undefined
  const shellCommand =
    options?.cwd && !absoluteCwd
      ? `cd "${escapeShellArg(options.cwd)}" && ${command}`
      : command
  const timeoutSeconds =
    options?.timeout !== undefined
      ? Math.ceil(Math.min(Math.max(1000, options.timeout), cubicleCommandLimit.maxMs) / 1000)
      : undefined

  return {
    argv: ['sh', '-c', shellCommand],
    execOptions: {
      ...(Object.keys(env).length > 0 ? { env } : {}),
      cwd: absoluteCwd,
      timeoutSeconds,
    },
  }
}

function toSnapshotRecord(snap: Snapshot): CubicleSnapshot {
  return {
    id: snap.id,
    provider: 'cubicle',
    name: snap.name,
    createdAt: new Date(snap.createdAt),
    metadata: {
      boxId: snap.box.id,
      boxName: snap.box.name,
      state: snap.state,
      size: snap.size,
      memorySaved: snap.memorySaved,
    },
  }
}

async function drainTextStream(
  iterable: AsyncIterable<Uint8Array>,
  onChunk?: (data: string) => void,
): Promise<string> {
  const decoder = new TextDecoder()
  let full = ''
  for await (const chunk of iterable) {
    const text = decoder.decode(chunk, { stream: true })
    if (text) {
      full += text
      onChunk?.(text)
    }
  }
  const tail = decoder.decode()
  if (tail) {
    full += tail
    onChunk?.(tail)
  }
  return full
}

const makeSandbox = (id: string, box: BoxRef, envs: Record<string, string> = {}): CubicleSandbox => ({
  id,
  box,
  envs: { ...envs },
  previews: new Map(),
})

export const cubicle = defineProvider<CubicleSandbox, ConfigWithClient, never, CubicleSnapshot>({
  name: 'cubicle',
  sizes: cubicleSizes,
  methods: {
    instances: {
      create: async (config: ConfigWithClient, options?: CreateInstanceOptions) => {
        const opts = (options ?? {}) as CubicleCreateOptions
        const snapshotId = opts.snapshotId
        const box = await getClient(config).boxes.create({
          name: opts.name,
          size: snapshotId ? opts.size : (opts.size ?? config.size ?? 'small'),
          baseImage: snapshotId ? undefined : (opts.baseImage ?? config.baseImage),
          snapshotId,
          includeMemory: opts.includeMemory,
          pauseOnIdleSeconds:
            opts.pauseOnIdleSeconds !== undefined
              ? opts.pauseOnIdleSeconds
              : config.pauseOnIdleSeconds,
          labels: toLabels(opts.metadata, opts.labels),
        })
        return { instance: makeSandbox(box.id, box, opts.envs), instanceId: box.id }
      },

      getById: async (config: ConfigWithClient, instanceId: string) => {
        const client = getClient(config)
        return ignoreNotFound(async () => {
          const info = await client.boxes.get(instanceId)
          return { instance: makeSandbox(info.id, client.boxes.ref(info)), instanceId: info.id }
        }, null)
      },

      list: async (config: ConfigWithClient) => {
        const client = getClient(config)
        return collect(client.boxes.list(), (info) => ({
          instance: makeSandbox(info.id, client.boxes.ref(info)),
          instanceId: info.id,
        }))
      },

      destroy: async (config: ConfigWithClient, instanceId: string) => {
        await ignoreNotFound(() => getClient(config).boxes.delete(instanceId), undefined)
      },

      runCommand: async (
        sandbox: CubicleSandbox,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        const startTime = Date.now()
        const { argv, execOptions } = toExecParams(sandbox, command, options)

        if (options?.background) {
          await sandbox.box.commands.start(argv, execOptions)
          return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startTime }
        }

        try {
          const { stdout, stderr, exitCode } = await sandbox.box.exec(argv, execOptions)
          return { stdout, stderr, exitCode, durationMs: Date.now() - startTime }
        } catch (err) {
          if (err instanceof CubicleCommandError && err.command.state === 'timeout') {
            return {
              stdout: '',
              stderr: err.message,
              exitCode: 124,
              durationMs: Date.now() - startTime,
            }
          }
          throw err
        }
      },

      streamCommand: async (
        sandbox: CubicleSandbox,
        command: string,
        options: RunCommandOptions,
      ): Promise<CommandResult> => {
        const startTime = Date.now()
        const { argv, execOptions } = toExecParams(sandbox, command, options)
        const started = await sandbox.box.commands.start(argv, execOptions)
        const waitTimeoutMs =
          (execOptions.timeoutSeconds ?? cubicleCommandLimit.defaultMs / 1000) * 1000 + 120_000

        const [stdout, stderr, finished] = await Promise.all([
          drainTextStream(sandbox.box.commands.stdout(started.id, { follow: true }), options.onStdout),
          drainTextStream(sandbox.box.commands.stderr(started.id, { follow: true }), options.onStderr),
          sandbox.box.commands.wait(started.id, { timeoutMs: waitTimeoutMs }),
        ])

        if (finished.state === 'timeout') {
          return {
            stdout,
            stderr: stderr || 'Command timed out',
            exitCode: 124,
            durationMs: Date.now() - startTime,
          }
        }
        if (finished.state !== 'complete') throw new CubicleCommandError(finished)

        return {
          stdout,
          stderr,
          exitCode: finished.exitCode ?? 1,
          durationMs: Date.now() - startTime,
        }
      },

      getInfo: async (sandbox: CubicleSandbox): Promise<InstanceInfo> => {
        const info = await sandbox.box.info()
        return {
          id: info.id,
          provider: 'cubicle',
          status:
            info.state === 'running' ? 'running' : info.state === 'failed' ? 'error' : 'stopped',
          createdAt: new Date(info.createdAt),
          timeout: 0,
          metadata: {
            name: info.name,
            size: info.size,
            baseImage: info.baseImage,
            state: info.state,
            memorySaved: info.memorySaved,
          },
        }
      },

      getUrl: async (sandbox: CubicleSandbox, options): Promise<string> => {
        if (options.public === true) {
          throw new Error(
            'Cubicle preview URLs are authenticated by default and do not currently support unauthenticated public URLs.',
          )
        }
        let preview = options.newToken ? undefined : sandbox.previews.get(options.port)
        if (!preview) {
          preview = await sandbox.box.previews.create(options.port)
          sandbox.previews.set(options.port, preview)
        }
        const protocol = options.protocol ?? 'https'
        const base = protocol === 'wss' || protocol === 'ws' ? preview.url : preview.browserUrl
        if (protocol === 'https') return base
        const u = new URL(base)
        u.protocol = `${protocol}:`
        return u.toString()
      },

      replacesUrlTokens: true,
      getInstance: (sandbox: CubicleSandbox) => sandbox,

      pause: async (sandbox: CubicleSandbox) => {
        await sandbox.box.pause({ includeMemory: true })
      },

      resume: async (sandbox: CubicleSandbox) => {
        await sandbox.box.start()
      },

      pauseCapabilities: cubiclePauseCapabilities,
      lifetime: cubicleLifetime,
      commandLimit: cubicleCommandLimit,

      filesystem: {
        readFile: (sandbox: CubicleSandbox, path: string) =>
          sandbox.box.files.read(path, { format: 'text' }),

        writeFile: async (sandbox: CubicleSandbox, path: string, content: string) => {
          await sandbox.box.files.write(path, content)
        },

        mkdir: async (sandbox: CubicleSandbox, path: string) => {
          const res = await sandbox.box.exec(['mkdir', '-p', '--', path])
          if (res.exitCode !== 0) {
            throw new Error(res.stderr.trim() || `Failed to create directory: ${path}`)
          }
        },

        readdir: (sandbox: CubicleSandbox, path: string): Promise<FileEntry[]> =>
          collect(sandbox.box.files.list(path), (entry) => ({
            name: entry.name,
            type: entry.type === 'dir' ? 'directory' : 'file',
            size: entry.size,
            modified: new Date(entry.modifiedAt),
          })),

        exists: (sandbox: CubicleSandbox, path: string) =>
          ignoreNotFound(async () => {
            await sandbox.box.files.getInfo(path)
            return true
          }, false),

        remove: async (sandbox: CubicleSandbox, path: string) => {
          await ignoreNotFound(async () => {
            try {
              await sandbox.box.files.remove(path)
            } catch (err) {
              if (!isNonEmptyDir(err)) throw err
              const res = await sandbox.box.exec(['rm', '-rf', '--', path])
              if (res.exitCode !== 0) {
                throw new Error(res.stderr.trim() || `Failed to remove: ${path}`)
              }
            }
          }, undefined)
        },
      },
    },

    snapshot: {
      // Captures rootfs + memory (processes survive), keeps the source Box running,
      // and survives deletion of the source Box.
      capabilities: { scope: 'rootfs', memory: true, destroysSource: false },

      create: async (
        config: ConfigWithClient,
        instanceId: string,
        options?: CreateSnapshotOptions,
      ): Promise<CubicleSnapshot> => {
        const name = options?.name ?? `csdk-${randomUUID().slice(0, 8)}`
        const snap = await getClient(config).boxes.snapshot(instanceId, name, {
          includeMemory: true,
        })
        return toSnapshotRecord(snap)
      },

      list: async (
        config: ConfigWithClient,
        options?: ListSnapshotsOptions,
      ): Promise<CubicleSnapshot[]> => {
        const instanceId = (options as (ListSnapshotsOptions & { instanceId?: string }) | undefined)
          ?.instanceId
        return collect(
          getClient(config).snapshots.list(instanceId ? { box: instanceId } : {}),
          toSnapshotRecord,
        )
      },

      delete: async (config: ConfigWithClient, snapshotId: string) => {
        await ignoreNotFound(() => getClient(config).snapshots.delete(snapshotId), undefined)
      },
    },
  },
})
