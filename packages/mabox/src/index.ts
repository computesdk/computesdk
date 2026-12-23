/**
 * @computesdk/mabox - Mabox provider for ComputeSDK.
 *
 * Connects ComputeSDK to Mabox Firecracker microVM sandboxes over the Control
 * Plane (`/v1/*`) and zero-DB Edge Data Plane (`/_mabox/agent/*`) with Golden
 * Snapshots, memory-preserving pause/resume, zero-freeze live disk snapshots,
 * RFC 9110 Range-striped binary file transfers, and persistent volumes.
 *
 * @see https://github.com/openma-ai/mabox
 */

import crypto from 'node:crypto'
import path from 'node:path'

import { defineProvider, escapeShellArg, TIMEOUT_EXIT_CODE } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateVolumeOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  RunCommandOptions,
  Volume,
} from '@computesdk/provider'
import type { Snapshot } from 'computesdk'

import {
  buildSingleFileTarHeader,
  clampHardTtlMs,
  decodeSnapshotId,
  EDGE_ARCHIVE_MAX_BYTES,
  EDGE_INLINE_WRITE_MAX_BYTES,
  EDGE_READ_PAGE_BYTES,
  encodeSnapshotId,
  extractSingleFileFromTar,
  isTransientTransportError,
  MaboxError,
  MaboxHttpClient,
  resolveConfig,
  SHELL_CHUNK_RAW_BYTES,
  type MaboxCheckpointRecord,
  type MaboxExecResult,
  type MaboxOperationResponse,
  type MaboxSandboxRecord,
  type MaboxVolumeRecord,
} from './api'
import {
  MABOX_DEFAULT_COMMAND_TIMEOUT_MS,
  MABOX_MAX_COMMAND_TIMEOUT_MS,
  maboxCommandLimit,
  maboxLifetime,
  maboxPauseCapabilities,
  maboxSizes,
  type MaboxConfig,
} from './metadata'

export {
  buildSingleFileTarHeader,
  decodeSnapshotId,
  deriveOciTemplateId,
  encodeSnapshotId,
  extractSingleFileFromTar,
  MaboxError,
  normalizeShapeKey,
  parseProfileShapeMap,
} from './api'
export {
  MABOX_DEFAULT_COMMAND_TIMEOUT_MS,
  MABOX_DEFAULT_LIFETIME_MS,
  MABOX_MAX_COMMAND_TIMEOUT_MS,
  MABOX_MAX_LIFETIME_MS,
  MABOX_MAX_MEMORY_MIB,
  MABOX_MAX_VCPUS,
  maboxCommandLimit,
  maboxLifetime,
  maboxMetadata,
  maboxPauseCapabilities,
  maboxSizes,
  type MaboxConfig,
} from './metadata'

/** Native sandbox handle exposed via `instance.getInstance()`. */
export interface MaboxSandbox {
  readonly id: string
  readonly nodeId?: string
  readonly envs: Record<string, string>
}

export interface MaboxVolume extends Volume {
  readonly sizeMib?: number
  readonly native?: MaboxVolumeRecord
}

type ConfigWithClient = MaboxConfig & { __client?: MaboxHttpClient }

interface SandboxState {
  client: MaboxHttpClient
  execSeq: number
  cachedWorkdir?: string
  workdirPromise?: Promise<string>
}

const sandboxStates = new WeakMap<MaboxSandbox, SandboxState>()

function getClient(config: ConfigWithClient): MaboxHttpClient {
  config.__client ??= new MaboxHttpClient(resolveConfig(config))
  return config.__client
}

function makeHandle(
  client: MaboxHttpClient,
  id: string,
  nodeId?: string,
  envs: Record<string, string> = {},
): MaboxSandbox {
  const sandbox: MaboxSandbox = { id, nodeId, envs: { ...envs } }
  sandboxStates.set(sandbox, { client, execSeq: 1 })
  return sandbox
}

function stateOf(sandbox: MaboxSandbox): SandboxState {
  const state = sandboxStates.get(sandbox)
  if (!state) {
    throw new Error('Not a Mabox sandbox created by this provider')
  }
  return state
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const DETACH_PREFIX = 'setsid nohup sh -c'

function isGoneStatus(observed: string | undefined): boolean {
  const s = String(observed ?? '').toLowerCase()
  return s === 'stopped' || s === 'destroyed' || s === 'failed'
}

function mapSandboxStatus(observed: string | undefined): InstanceInfo['status'] {
  const s = String(observed ?? '').toLowerCase()
  if (s === 'running' || s === 'ready') return 'running'
  if (s === 'failed' || s === 'error') return 'error'
  return 'stopped'
}

function extractRequestedImage(options: CreateInstanceOptions | undefined): string | undefined {
  const raw = options?.image as unknown
  if (typeof raw === 'string' && raw.trim()) return raw.trim()
  if (raw && typeof raw === 'object') {
    const rec = raw as Record<string, unknown>
    const candidate = rec.ref ?? rec.image ?? rec.name
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

function resolveCreateResources(
  options: CreateInstanceOptions | undefined,
  defaultVcpu: number,
  defaultMemMib: number,
): { vcpu: number; memMib: number; diskSizeMib?: number } {
  const raw = (options ?? {}) as Record<string, unknown>
  const resObj = (raw.resources && typeof raw.resources === 'object'
    ? (raw.resources as Record<string, unknown>)
    : undefined)

  const rawVcpu = raw.vcpus ?? raw.cpus ?? raw.cpu ?? resObj?.vcpus ?? resObj?.cpu ?? defaultVcpu
  let rawMemMib =
    raw.memoryMiB ?? raw.memoryMib ?? raw.memoryMb ?? raw.memoryMB ?? raw.memory ?? resObj?.memoryMiB ?? resObj?.memoryMb
  if (rawMemMib === undefined && resObj?.memoryGB !== undefined) {
    rawMemMib = Number(resObj.memoryGB) * 1024
  }
  if (rawMemMib === undefined) {
    rawMemMib = defaultMemMib
  }

  const rawDiskGb = raw.diskGb ?? resObj?.diskGb ?? resObj?.disk_gb
  const rawDiskMib = raw.diskSizeMib ?? raw.disk_size_mib
  let diskSizeMib: number | undefined
  if (rawDiskMib !== undefined && Number.isFinite(Number(rawDiskMib)) && Number(rawDiskMib) > 0) {
    diskSizeMib = Math.max(64, Math.round(Number(rawDiskMib)))
  } else if (rawDiskGb !== undefined && Number.isFinite(Number(rawDiskGb)) && Number(rawDiskGb) > 0) {
    diskSizeMib = Math.max(64, Math.round(Number(rawDiskGb) * 1024))
  }

  return {
    vcpu: Math.max(1, Math.round(Number(rawVcpu) || defaultVcpu)),
    memMib: Math.max(128, Math.round(Number(rawMemMib) || defaultMemMib)),
    diskSizeMib,
  }
}

function mapVolumeMounts(options: CreateInstanceOptions | undefined): Record<string, unknown>[] {
  const rawVolumes = Array.isArray(options?.volumes) ? options.volumes : []
  return rawVolumes.map((entry, idx) => {
    const rec = entry as unknown as Record<string, unknown>
    const volField = rec.volume
    const volObj = volField && typeof volField === 'object' ? (volField as Record<string, unknown>) : undefined
    const volumeId =
      typeof volField === 'string'
        ? volField
        : (volObj?.id ?? volObj?.name ?? rec.volumeId ?? rec.id)
    if (!volumeId || typeof volumeId !== 'string') {
      throw new Error(`Invalid volume mount entry at index ${idx}: missing volume id`)
    }
    const mountPath = String(rec.mountPath ?? rec.path ?? '/mnt/volume')
    const readOnly = Boolean(rec.readOnly)
    const nativeObj =
      volObj?.native && typeof volObj.native === 'object'
        ? (volObj.native as Record<string, unknown>)
        : undefined
    const volSizeMib = Number(volObj?.sizeMib ?? nativeObj?.size_mib ?? rec.sizeMib ?? 2048)
    return {
      name: `vol-${idx}`,
      kind: 'volume',
      source: volumeId,
      mount_path: mountPath,
      read_only: readOnly,
      write_mode: readOnly ? 'read_only' : 'read_write',
      volume: {
        volume_id: volumeId,
        driver: 'block_ublk',
        size_mib: Number.isFinite(volSizeMib) && volSizeMib > 0 ? Math.round(volSizeMib) : 2048,
      },
    }
  })
}

async function withTransientEdgeRetry<T>(fn: () => Promise<T>): Promise<T> {
  const startMs = Date.now()
  for (;;) {
    try {
      return await fn()
    } catch (err) {
      if (isTransientTransportError(err) && Date.now() - startMs < 20_000) {
        await new Promise((r) => setTimeout(r, 40))
        continue
      }
      throw err
    }
  }
}

function isUnsupportedRouteError(err: unknown): boolean {
  return err instanceof MaboxError && (err.statusCode === 404 || err.statusCode === 405 || err.statusCode === 501)
}

async function runCommandImpl(
  sandbox: MaboxSandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const state = stateOf(sandbox)
  const { client } = state
  const mergedEnv: Record<string, string> = { ...sandbox.envs, ...(options?.env ?? {}) }
  for (const name of Object.keys(mergedEnv)) {
    if (!ENV_NAME.test(name)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(name)}`)
    }
  }

  let fullCommand = command
  if (options?.background) {
    const inner = options.cwd ? `cd "${escapeShellArg(options.cwd)}" && ${command}` : command
    fullCommand = `${DETACH_PREFIX} "${escapeShellArg(inner)}" >/dev/null 2>&1 </dev/null &`
  }

  const startMs = Date.now()
  const timeoutMs = Math.min(
    MABOX_MAX_COMMAND_TIMEOUT_MS,
    Math.max(1, Math.ceil(options?.timeout ?? MABOX_DEFAULT_COMMAND_TIMEOUT_MS)),
  )
  const deadline = startMs + timeoutMs

  // Fast path: zero-DB Edge Data Plane (`/_mabox/agent/{sandbox}/exec`)
  if (client.hasEdgeDataPlane) {
    while (Date.now() < deadline) {
      const reqId = state.execSeq++
      try {
        const payload: Record<string, unknown> = {
          program: '/bin/sh',
          args: ['-c', fullCommand],
          timeout_ms: timeoutMs,
          request_id: reqId,
        }
        if (options?.cwd && !options.background) payload.cwd = options.cwd
        if (Object.keys(mergedEnv).length > 0) payload.env = mergedEnv

        const r = await client.edgeReq<MaboxExecResult>(
          'POST',
          `/_mabox/agent/${encodeURIComponent(sandbox.id)}/exec`,
          payload,
          timeoutMs + 10_000,
        )
        const durationMs = Date.now() - startMs
        const stdout =
          typeof r.stdout_text === 'string'
            ? r.stdout_text
            : Buffer.from(r.stdout ?? []).toString('utf8')
        const stderr =
          typeof r.stderr_text === 'string'
            ? r.stderr_text
            : Buffer.from(r.stderr ?? []).toString('utf8')

        if (r.timed_out || (r.error && r.error.includes('exec_timed_out'))) {
          return {
            stdout,
            stderr: `${stderr}${stderr && !stderr.endsWith('\n') ? '\n' : ''}Command timed out after ${timeoutMs}ms`,
            exitCode: TIMEOUT_EXIT_CODE,
            durationMs,
          }
        }
        if (r.error && r.error.length > 0 && Number(r.exit_code ?? -1) === -1) {
          throw new MaboxError(`Edge exec ${sandbox.id} error: ${r.error}`)
        }
        return { exitCode: Number(r.exit_code ?? 0), stdout, stderr, durationMs }
      } catch (err) {
        if (err instanceof Error && err.message.includes('exec_timed_out')) {
          return {
            stdout: '',
            stderr: `Command timed out after ${timeoutMs}ms`,
            exitCode: TIMEOUT_EXIT_CODE,
            durationMs: Date.now() - startMs,
          }
        }
        if (isTransientTransportError(err) && Date.now() - startMs < 20_000) {
          await new Promise((r) => setTimeout(r, 40))
          continue
        }
        throw err
      }
    }
    return {
      stdout: '',
      stderr: `Command timed out after ${timeoutMs}ms`,
      exitCode: TIMEOUT_EXIT_CODE,
      durationMs: Date.now() - startMs,
    }
  }

  // Control Plane fallback (`POST /v1/exec`)
  let attempt = 0
  while (Date.now() < deadline) {
    attempt += 1
    const rec = await client.getSandbox(sandbox.id)
    if (!rec) throw new MaboxError(`Sandbox ${sandbox.id} not found`, 404)
    const reqId = state.execSeq++
    const execBody: Record<string, unknown> = {
      tenant: client.config.tenant,
      sandbox: sandbox.id,
      expected_revision: rec.revision,
      idempotency_key: `exec-${sandbox.id}-${reqId}-${attempt}-${Date.now()}`,
      request_id: reqId,
      program: '/bin/sh',
      args: ['-c', fullCommand],
      timeout_ms: timeoutMs,
    }
    if (options?.cwd && !options.background) execBody.cwd = options.cwd
    if (Object.keys(mergedEnv).length > 0) execBody.env = mergedEnv

    const op = await client.req<{ operation_id: string }>('POST', '/v1/exec', execBody)
    let retryVsock = false
    while (Date.now() < deadline) {
      const pollWait = Math.min(10_000, Math.max(500, deadline - Date.now()))
      const st = await client.req<{
        phase?: string
        error?: string
        result?: { exit_code?: number; stdout?: number[]; stderr?: number[] }
      }>('GET', `/v1/exec/${op.operation_id}?wait_ms=${pollWait}`, undefined, pollWait + 10_000)
      if (st.phase === 'Succeeded') {
        const r = st.result ?? {}
        return {
          exitCode: Number(r.exit_code ?? 0),
          stdout: Buffer.from(r.stdout ?? []).toString('utf8'),
          stderr: Buffer.from(r.stderr ?? []).toString('utf8'),
          durationMs: Date.now() - startMs,
        }
      }
      if (st.phase === 'Failed') {
        const errStr = String(st.error ?? '')
        if (errStr.includes('exec_timed_out')) {
          return {
            stdout: '',
            stderr: `Command timed out after ${timeoutMs}ms`,
            exitCode: TIMEOUT_EXIT_CODE,
            durationMs: Date.now() - startMs,
          }
        }
        if (
          (errStr.includes('vsock handshake') ||
            errStr.includes('Broken pipe') ||
            errStr.includes('Connection reset') ||
            errStr.includes('guest-agent I/O failed')) &&
          Date.now() - startMs < 20_000
        ) {
          retryVsock = true
          await new Promise((r) => setTimeout(r, 50))
          break
        }
        throw new MaboxError(`exec ${sandbox.id} failed: ${JSON.stringify(st)}`)
      }
    }
    if (!retryVsock) break
  }

  return {
    stdout: '',
    stderr: `Command timed out after ${timeoutMs}ms`,
    exitCode: TIMEOUT_EXIT_CODE,
    durationMs: Date.now() - startMs,
  }
}

async function resolveAbsPath(sandbox: MaboxSandbox, rawPath: string): Promise<string> {
  const trimmed = String(rawPath ?? '')
  if (!trimmed) {
    throw new Error('Filesystem path must not be empty')
  }
  if (trimmed.startsWith('/')) {
    return path.posix.normalize(trimmed)
  }
  const state = stateOf(sandbox)
  if (!state.cachedWorkdir) {
    if (!state.workdirPromise) {
      state.workdirPromise = runCommandImpl(sandbox, 'pwd', { timeout: 15_000 })
        .then((res) => {
          const first = res.stdout.trim().split('\n')[0]?.trim() ?? ''
          state.cachedWorkdir = first.startsWith('/') ? first : '/root'
          return state.cachedWorkdir
        })
        .catch(() => {
          state.cachedWorkdir = '/root'
          return '/root'
        })
    }
    await state.workdirPromise
  }
  return path.posix.resolve(state.cachedWorkdir || '/root', trimmed)
}

async function writeBufferViaShell(sandbox: MaboxSandbox, absPath: string, buf: Buffer): Promise<void> {
  const parentDir = path.posix.dirname(absPath)
  if (buf.length === 0) {
    const res = await runCommandImpl(
      sandbox,
      `mkdir -p -- "${escapeShellArg(parentDir)}" && : > "${escapeShellArg(absPath)}"`,
    )
    if (res.exitCode !== 0) throw new Error(`writeFile ${absPath} failed: ${res.stderr}`)
    return
  }
  for (let offset = 0; offset < buf.length; offset += SHELL_CHUNK_RAW_BYTES) {
    const slice = buf.subarray(offset, Math.min(buf.length, offset + SHELL_CHUNK_RAW_BYTES))
    const b64 = slice.toString('base64')
    const redir = offset === 0 ? '>' : '>>'
    const prefix = offset === 0 ? `mkdir -p -- "${escapeShellArg(parentDir)}" && ` : ''
    const res = await runCommandImpl(
      sandbox,
      `${prefix}printf '%s' '${b64}' | base64 -d ${redir} "${escapeShellArg(absPath)}"`,
    )
    if (res.exitCode !== 0) throw new Error(`writeFile ${absPath} failed: ${res.stderr}`)
  }
}

async function readFileBuffer(sandbox: MaboxSandbox, absPath: string): Promise<Buffer> {
  const { client } = stateOf(sandbox)
  if (client.hasEdgeDataPlane) {
    try {
      return await withTransientEdgeRetry(() =>
        client.edgeDownloadRawFileStriped(
          `/_mabox/agent/${encodeURIComponent(sandbox.id)}/fs/raw?path=${encodeURIComponent(absPath)}`,
          300_000,
        ),
      )
    } catch (err) {
      if (!isUnsupportedRouteError(err)) {
        throw err
      }
    }

    try {
      const tarBuf = await withTransientEdgeRetry(() =>
        client.edgeDownloadBytes(
          `/_mabox/agent/${encodeURIComponent(sandbox.id)}/archive?path=${encodeURIComponent(absPath)}`,
          300_000,
        ),
      )
      return extractSingleFileFromTar(tarBuf)
    } catch {
      // Fall through to offset-paginated `/fs/read`.
    }

    const chunks: Buffer[] = []
    let offset = 0
    for (;;) {
      const page = await withTransientEdgeRetry(() =>
        client.edgeReq<{
          data_base64?: string
          data?: number[]
          text?: string
          truncated?: boolean
        }>('POST', `/_mabox/agent/${encodeURIComponent(sandbox.id)}/fs/read`, {
          path: absPath,
          offset,
          max_bytes: EDGE_READ_PAGE_BYTES,
        }),
      )
      const pageBuf =
        typeof page?.data_base64 === 'string'
          ? Buffer.from(page.data_base64, 'base64')
          : Array.isArray(page?.data)
            ? Buffer.from(page.data)
            : Buffer.from(String(page?.text ?? ''), 'utf8')
      if (pageBuf.length > 0) {
        chunks.push(pageBuf)
        offset += pageBuf.length
      }
      if (!page?.truncated || pageBuf.length === 0) break
    }
    return Buffer.concat(chunks)
  }

  const res = await runCommandImpl(sandbox, `base64 -- "${escapeShellArg(absPath)}" | tr -d '\\n'`)
  if (res.exitCode !== 0) throw new Error(`readFile ${absPath} failed: ${res.stderr}`)
  return Buffer.from(res.stdout.trim(), 'base64')
}

async function pauseAndReturnCheckpoint(client: MaboxHttpClient, sbId: string): Promise<string> {
  const rec = await client.getSandbox(sbId)
  if (!rec) throw new MaboxError(`Sandbox ${sbId} not found`, 404)
  const ckptId = `ckpt-${sbId}-${Date.now()}`
  const op = await client.req<MaboxOperationResponse>('POST', '/v1/command', {
    op: 'pause',
    tenant: client.config.tenant,
    sandbox: sbId,
    expected_revision: rec.revision,
    idempotency_key: `pause-${ckptId}`,
    checkpoint_id: ckptId,
  })
  if (op?.operation_id) {
    await client.waitOperation(op.operation_id, 180_000)
  } else {
    await client.waitObserved(sbId, 'Paused', 180_000)
  }
  return ckptId
}

function toVolume(rec: MaboxVolumeRecord, fallbackName: string, fallbackSizeMib?: number): MaboxVolume {
  const id = rec.volume_id || fallbackName
  const sizeMib = rec.size_mib ?? fallbackSizeMib
  return {
    id,
    name: id,
    provider: 'mabox',
    sizeMib,
    sizeBytes: sizeMib !== undefined ? sizeMib * 1024 * 1024 : undefined,
    createdAt: rec.created_at_unix_ms ? new Date(rec.created_at_unix_ms) : new Date(),
    native: rec,
  }
}

function toSnapshot(sourceSandbox: string, rec: MaboxCheckpointRecord): Snapshot {
  const ckptId = String(rec.checkpoint_id ?? rec.id ?? '')
  return {
    id: encodeSnapshotId(sourceSandbox, ckptId),
    provider: 'mabox',
    createdAt: rec.created_at_unix_ms ? new Date(rec.created_at_unix_ms) : new Date(),
    metadata: {
      sourceSandboxId: sourceSandbox,
      checkpointId: ckptId,
      ...(rec.metadata ?? {}),
    },
  }
}

export const mabox = defineProvider<MaboxSandbox, ConfigWithClient, never, Snapshot, MaboxVolume>({
  name: 'mabox',
  sizes: maboxSizes,
  methods: {
    instances: {
      create: async (config: ConfigWithClient, options?: CreateInstanceOptions) => {
        const client = getClient(config)
        const signal = options?.signal
        signal?.throwIfAborted()

        const sbId = options?.name?.trim() || `csdk-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
        const { vcpu, memMib, diskSizeMib } = resolveCreateResources(
          options,
          client.config.defaultVcpu,
          client.config.defaultMemMib,
        )
        const nowMs = Date.now()
        const hardTtlMs = clampHardTtlMs(options?.timeout)
        const renewalWindowMs = Math.min(30_000, Math.max(1_000, Math.floor(hardTtlMs / 10)))
        const explicitNodeId = (options as Record<string, unknown> | undefined)?.nodeId as string | undefined
        const nodeId = explicitNodeId ?? client.pickNodeId()

        if (options?.snapshotId) {
          const { sourceSandbox, checkpointId } = decodeSnapshotId(String(options.snapshotId))
          const forkBody: Record<string, unknown> = {
            op: 'fork',
            source_tenant: client.config.tenant,
            source_sandbox: sourceSandbox,
            child_tenant: client.config.tenant,
            child_sandbox: sbId,
            idempotency_key: `fork-${sbId}-${nowMs}`,
            now_unix_ms: nowMs,
          }
          if (checkpointId) {
            forkBody.checkpoint_id = checkpointId
            if (client.config.snapshotMode !== 'pause') {
              forkBody.restore_mode = 'disk'
            }
          }
          const fk = await client.req<MaboxOperationResponse>('POST', '/v1/command', forkBody, 180_000, signal)
          const assignNodeId = explicitNodeId ?? (checkpointId ? 'auto' : nodeId)
          let assignedOpId: string | undefined
          if (assignNodeId) {
            const assigned = await client.req<MaboxOperationResponse>(
              'POST',
              '/v1/command',
              {
                op: 'assign',
                tenant: client.config.tenant,
                sandbox: sbId,
                node_id: assignNodeId,
                expected_revision: fk.sandbox?.revision,
                idempotency_key: `assign-${sbId}-${nowMs}`,
              },
              180_000,
              signal,
            )
            assignedOpId = assigned?.operation_id
          }
          if (assignedOpId) {
            await client.waitOperation(assignedOpId, 180_000, signal)
          } else {
            await client.waitObserved(sbId, 'Running', 180_000, signal)
          }
          const handle = makeHandle(
            client,
            sbId,
            assignNodeId === 'auto' ? undefined : assignNodeId,
            options.envs,
          )
          return { instance: handle, instanceId: sbId }
        }

        const volumeMounts = mapVolumeMounts(options)
        const requestedImage = extractRequestedImage(options)
        const requestedTemplateRaw = options?.templateId ?? (options as Record<string, unknown> | undefined)?.template
        let resolvedTemplate =
          typeof requestedTemplateRaw === 'string' && requestedTemplateRaw.trim()
            ? requestedTemplateRaw.trim()
            : undefined
        let effectiveImageRef = client.config.imageRef
        let useAutoPlacement = volumeMounts.length > 0 && !explicitNodeId
        let triggerAsyncOciBake = false

        if (requestedImage && !resolvedTemplate) {
          if (client.config.ociMode === 'direct') {
            effectiveImageRef = requestedImage.startsWith('oci://')
              ? requestedImage
              : `oci://${requestedImage}`
          } else {
            const readyTpl = await client.checkOciTemplateReady(requestedImage, vcpu, memMib)
            if (readyTpl) {
              resolvedTemplate = readyTpl
              effectiveImageRef = ''
              if (!explicitNodeId) useAutoPlacement = true
            } else {
              effectiveImageRef = requestedImage.startsWith('oci://')
                ? requestedImage
                : `oci://${requestedImage}`
              triggerAsyncOciBake = true
            }
          }
        } else if (resolvedTemplate) {
          effectiveImageRef = ''
          if (!explicitNodeId) useAutoPlacement = true
        }

        const spec: Record<string, unknown> = {
          image_ref: effectiveImageRef,
          vcpu_count: vcpu,
          memory_mib: memMib,
          hard_ttl_ms: hardTtlMs,
          lease_ttl_ms: hardTtlMs,
          renewal_window_ms: renewalWindowMs,
        }
        if (diskSizeMib !== undefined) {
          spec.disk_size_mib = diskSizeMib
        }

        const policy: Record<string, unknown> = {
          autopause: { enabled: false, idle_ttl_ms: Math.max(600_000, hardTtlMs), grace_period_ms: 30_000 },
          network: { default_ingress: 'Deny', default_egress: 'Allow', mode: 'tap', rules: [] },
          vaults: [],
          mounts: volumeMounts,
        }
        if (client.config.cpuBurstVcpus && client.config.cpuBurstVcpus > vcpu) {
          policy.cpu_burst_vcpus = client.config.cpuBurstVcpus
        }
        if (options?.envs && Object.keys(options.envs).length > 0) {
          policy.template_env = options.envs
        }

        const createPayload: Record<string, unknown> = {
          op: 'create',
          tenant: client.config.tenant,
          sandbox: sbId,
          spec,
          policy,
          idempotency_key: `create-${sbId}-${nowMs}`,
          now_unix_ms: nowMs,
        }

        if (resolvedTemplate) {
          createPayload.template = resolvedTemplate
        } else if (volumeMounts.length === 0 && !requestedImage && diskSizeMib === undefined) {
          const matchedProfile = await client.resolveProfileForShape(vcpu, memMib)
          if (matchedProfile) {
            createPayload.profile = matchedProfile
          }
        }

        const created = await client.req<MaboxOperationResponse>(
          'POST',
          '/v1/command',
          createPayload,
          180_000,
          signal,
        )

        let assignedOpId: string | undefined
        const assignNodeId = useAutoPlacement ? 'auto' : nodeId
        if (assignNodeId) {
          const assigned = await client.req<MaboxOperationResponse>(
            'POST',
            '/v1/command',
            {
              op: 'assign',
              tenant: client.config.tenant,
              sandbox: sbId,
              node_id: assignNodeId,
              expected_revision: created.sandbox?.revision,
              idempotency_key: `assign-${sbId}-${nowMs}`,
            },
            180_000,
            signal,
          )
          assignedOpId = assigned?.operation_id
        }
        if (assignedOpId) {
          await client.waitOperation(assignedOpId, 180_000, signal)
        } else {
          await client.waitObserved(sbId, 'Running', 180_000, signal)
        }
        if (triggerAsyncOciBake && requestedImage) {
          client.triggerBackgroundOciTemplateBake(requestedImage, vcpu, memMib)
        }

        const handle = makeHandle(
          client,
          sbId,
          assignNodeId === 'auto' ? undefined : assignNodeId,
          options?.envs,
        )
        return { instance: handle, instanceId: sbId }
      },

      getById: async (config: ConfigWithClient, instanceId: string) => {
        const client = getClient(config)
        const rec = await client.getSandbox(instanceId)
        if (!rec || isGoneStatus(rec.observed)) return null
        return {
          instance: makeHandle(client, instanceId, rec.assigned_node ?? undefined),
          instanceId,
        }
      },

      list: async (config: ConfigWithClient) => {
        const client = getClient(config)
        const rows = await client.listSandboxes()
        return rows
          .filter((rec) => !isGoneStatus(rec.observed))
          .map((rec) => ({
            instance: makeHandle(client, rec.sandbox, rec.assigned_node ?? undefined),
            instanceId: rec.sandbox,
          }))
      },

      destroy: async (config: ConfigWithClient, instanceId: string) => {
        const client = getClient(config)
        const rec = await client.getSandbox(instanceId)
        if (!rec || isGoneStatus(rec.observed)) return
        const op = await client.req<MaboxOperationResponse>('POST', '/v1/command', {
          op: 'destroy',
          tenant: client.config.tenant,
          sandbox: instanceId,
          expected_revision: rec.revision,
          idempotency_key: `destroy-${instanceId}-${Date.now()}`,
        })
        if (op?.operation_id) {
          await client.waitOperation(op.operation_id, 30_000).catch(() => undefined)
        } else {
          await client.waitObserved(instanceId, 'Stopped', 30_000).catch(() => undefined)
        }
      },

      runCommand: runCommandImpl,

      getInfo: async (sandbox: MaboxSandbox): Promise<InstanceInfo> => {
        const { client } = stateOf(sandbox)
        const rec = await client.getSandbox(sandbox.id)
        if (!rec) throw new MaboxError(`Mabox sandbox ${sandbox.id} not found`, 404)
        return {
          id: sandbox.id,
          provider: 'mabox',
          status: mapSandboxStatus(rec.observed),
          createdAt: rec.created_at_unix_ms ? new Date(rec.created_at_unix_ms) : new Date(),
          timeout: rec.spec?.hard_ttl_ms ?? maboxLifetime.defaultMs,
          metadata: {
            tenant: rec.tenant ?? client.config.tenant,
            observed: rec.observed,
            ...(rec.assigned_node ? { nodeId: rec.assigned_node } : {}),
            ...(rec.spec ? { spec: rec.spec } : {}),
          },
        }
      },

      getUrl: async (sandbox: MaboxSandbox, options): Promise<string> => {
        const { client } = stateOf(sandbox)
        const port = options.port
        if (!Number.isInteger(port) || port < 1 || port > 65_535) {
          throw new Error(`Invalid port number: ${port}`)
        }
        if (client.config.previewDomain) {
          const scheme = options.protocol ?? 'https'
          return `${scheme}://${port}-${sandbox.id}.${client.config.previewDomain}`
        }
        const url = new URL(`/_mabox/proxy/${encodeURIComponent(sandbox.id)}/${port}`, client.edgeOrigin)
        if (options.protocol) {
          url.protocol = `${options.protocol}:`
        }
        return url.toString()
      },

      getInstance: (sandbox: MaboxSandbox) => sandbox,

      pause: async (sandbox: MaboxSandbox) => {
        await pauseAndReturnCheckpoint(stateOf(sandbox).client, sandbox.id)
      },

      resume: async (sandbox: MaboxSandbox) => {
        const { client } = stateOf(sandbox)
        const rec = await client.getSandbox(sandbox.id)
        if (!rec) throw new MaboxError(`Sandbox ${sandbox.id} not found`, 404)
        const op = await client.req<MaboxOperationResponse>('POST', '/v1/command', {
          op: 'resume',
          tenant: client.config.tenant,
          sandbox: sandbox.id,
          expected_revision: rec.revision,
          idempotency_key: `resume-${sandbox.id}-${Date.now()}`,
        })
        if (op?.operation_id) {
          await client.waitOperation(op.operation_id, 180_000)
        } else {
          await client.waitObserved(sandbox.id, 'Running', 180_000)
        }
      },

      pauseCapabilities: maboxPauseCapabilities,
      lifetime: maboxLifetime,
      commandLimit: maboxCommandLimit,

      filesystem: {
        readFile: async (sandbox: MaboxSandbox, filePath: string): Promise<string> => {
          const absPath = await resolveAbsPath(sandbox, filePath)
          const buf = await readFileBuffer(sandbox, absPath)
          return buf.toString('utf8')
        },

        writeFile: async (sandbox: MaboxSandbox, filePath: string, content: string): Promise<void> => {
          const absPath = await resolveAbsPath(sandbox, filePath)
          const buf = Buffer.from(content, 'utf8')
          const { client } = stateOf(sandbox)

          if (client.hasEdgeDataPlane) {
            if (buf.length <= EDGE_ARCHIVE_MAX_BYTES) {
              try {
                await withTransientEdgeRetry(() =>
                  client.edgeStreamUpload(
                    'PUT',
                    `/_mabox/agent/${encodeURIComponent(sandbox.id)}/fs/raw?path=${encodeURIComponent(absPath)}&create_parents=true`,
                    [buf],
                    'application/octet-stream',
                    300_000,
                  ),
                )
                return
              } catch (err) {
                if (!isUnsupportedRouteError(err)) throw err
              }
            }

            if (buf.length <= EDGE_INLINE_WRITE_MAX_BYTES) {
              await withTransientEdgeRetry(() =>
                client.edgeReq('POST', `/_mabox/agent/${encodeURIComponent(sandbox.id)}/fs/write`, {
                  path: absPath,
                  data_base64: buf.toString('base64'),
                  create_parents: true,
                }),
              )
              return
            }

            const parentDir = path.posix.dirname(absPath)
            const fileName = path.posix.basename(absPath)
            const fileNameBytes = Buffer.byteLength(fileName, 'utf8')
            if (buf.length <= EDGE_ARCHIVE_MAX_BYTES && fileNameBytes >= 1 && fileNameBytes <= 100) {
              const header = buildSingleFileTarHeader(fileName, buf.length, 0o644)
              const rem = buf.length % 512
              const pad = rem === 0 ? Buffer.alloc(0) : Buffer.alloc(512 - rem, 0)
              const trailer = Buffer.alloc(1024, 0)
              try {
                await withTransientEdgeRetry(() =>
                  client.edgeStreamUpload(
                    'PUT',
                    `/_mabox/agent/${encodeURIComponent(sandbox.id)}/archive?path=${encodeURIComponent(parentDir)}&create_parents=true`,
                    [header, buf, pad, trailer],
                    'application/x-tar',
                    300_000,
                  ),
                )
                return
              } catch (err) {
                if (!(err instanceof MaboxError && err.statusCode === 413)) throw err
              }
            }
          }
          await writeBufferViaShell(sandbox, absPath, buf)
        },

        mkdir: async (sandbox: MaboxSandbox, dirPath: string): Promise<void> => {
          const absPath = await resolveAbsPath(sandbox, dirPath)
          const res = await runCommandImpl(sandbox, `mkdir -p -- "${escapeShellArg(absPath)}"`)
          if (res.exitCode !== 0) {
            throw new Error(`Failed to create directory ${absPath}: ${res.stderr.trim() || `exit code ${res.exitCode}`}`)
          }
        },

        readdir: async (sandbox: MaboxSandbox, dirPath: string): Promise<FileEntry[]> => {
          const absPath = await resolveAbsPath(sandbox, dirPath)
          const q = `"${escapeShellArg(absPath)}"`
          const res = await runCommandImpl(
            sandbox,
            `test -d ${q} || { echo "Not a directory" >&2; exit 1; }; LC_ALL=C ls -la -- ${q}/`,
          )
          if (res.exitCode !== 0) {
            throw new Error(`Cannot read directory ${absPath}: ${res.stderr.trim() || `exit code ${res.exitCode}`}`)
          }
          const entries: FileEntry[] = []
          for (const line of res.stdout.split('\n')) {
            if (!line.trim() || line.startsWith('total ')) continue
            const parts = line.split(/\s+/)
            if (parts.length < 9) continue
            const name = parts.slice(8).join(' ')
            if (name === '.' || name === '..') continue
            entries.push({
              name: parts[0].startsWith('l') ? name.split(' -> ')[0] : name,
              type: parts[0].startsWith('d') ? 'directory' : 'file',
              size: Number.parseInt(parts[4], 10) || 0,
              modified: new Date(),
            })
          }
          return entries
        },

        exists: async (sandbox: MaboxSandbox, targetPath: string): Promise<boolean> => {
          const absPath = await resolveAbsPath(sandbox, targetPath)
          const { client } = stateOf(sandbox)
          if (client.hasEdgeDataPlane) {
            try {
              const res = await withTransientEdgeRetry(() =>
                client.edgeReq<{ exists?: boolean }>(
                  'POST',
                  `/_mabox/agent/${encodeURIComponent(sandbox.id)}/fs/stat`,
                  { path: absPath },
                ),
              )
              return Boolean(res.exists)
            } catch (err) {
              if (!isUnsupportedRouteError(err)) throw err
            }
          }
          const res = await runCommandImpl(sandbox, `test -e "${escapeShellArg(absPath)}"`)
          return res.exitCode === 0
        },

        remove: async (sandbox: MaboxSandbox, targetPath: string): Promise<void> => {
          const absPath = await resolveAbsPath(sandbox, targetPath)
          const { client } = stateOf(sandbox)
          if (client.hasEdgeDataPlane) {
            try {
              await withTransientEdgeRetry(() =>
                client.edgeReq('POST', `/_mabox/agent/${encodeURIComponent(sandbox.id)}/fs/remove`, {
                  path: absPath,
                  recursive: true,
                }),
              )
              return
            } catch (err) {
              if (!isUnsupportedRouteError(err)) throw err
            }
          }
          const res = await runCommandImpl(sandbox, `rm -rf -- "${escapeShellArg(absPath)}"`)
          if (res.exitCode !== 0) {
            throw new Error(`Failed to remove ${absPath}: ${res.stderr.trim() || `exit code ${res.exitCode}`}`)
          }
        },
      },
    },

    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: false,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'immediate',
      },

      create: async (
        config: ConfigWithClient,
        instanceId: string,
        options?: CreateSnapshotOptions,
      ): Promise<Snapshot> => {
        const client = getClient(config)
        if (client.config.snapshotMode === 'pause') {
          const ckptId = await pauseAndReturnCheckpoint(client, instanceId)
          if (client.config.waitSnapshotDurable) {
            await client.waitCheckpointDurable(instanceId, ckptId, 180_000)
          }
          return toSnapshot(instanceId, { checkpoint_id: ckptId, created_at_unix_ms: Date.now() })
        }

        const handle = makeHandle(client, instanceId)
        const syncRes = await runCommandImpl(handle, 'sync', { timeout: 30_000 })
        if (syncRes.exitCode !== 0) {
          throw new MaboxError(`Guest sync before live disk snapshot failed: ${syncRes.stderr}`)
        }
        const ckptId = `snap-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
        const op = await client.req<MaboxOperationResponse>(
          'POST',
          `/v1/sandboxes/${encodeURIComponent(instanceId)}/live-disk-snapshots`,
          {
            tenant: client.config.tenant,
            checkpoint_id: ckptId,
            idempotency_key: `lds-${instanceId}-${ckptId}`,
            metadata: options?.metadata ?? (options?.name ? { name: options.name } : {}),
          },
        )
        if (op?.operation_id) {
          await client.waitOperation(op.operation_id, 180_000)
        }
        if (client.config.waitSnapshotDurable) {
          await client.waitCheckpointDurable(instanceId, ckptId, 180_000)
        }
        return toSnapshot(instanceId, {
          checkpoint_id: ckptId,
          created_at_unix_ms: Date.now(),
          metadata: options?.name ? { name: options.name } : undefined,
        })
      },

      list: async (config: ConfigWithClient, options?: ListSnapshotsOptions): Promise<Snapshot[]> => {
        const instanceId = options?.instanceId ?? options?.sandboxId
        if (!instanceId) return []
        const client = getClient(config)
        const res = await client.req<{ checkpoints?: MaboxCheckpointRecord[] }>(
          'GET',
          `/v1/sandboxes/${encodeURIComponent(instanceId)}/checkpoints?tenant=${encodeURIComponent(client.config.tenant)}`,
        )
        const rows = Array.isArray(res?.checkpoints) ? res.checkpoints : []
        const limited = options?.limit !== undefined ? rows.slice(0, options.limit) : rows
        return limited.map((row) => toSnapshot(instanceId, row))
      },

      delete: async (config: ConfigWithClient, snapshotId: string): Promise<void> => {
        const { sourceSandbox, checkpointId } = decodeSnapshotId(snapshotId)
        if (!checkpointId) return
        const client = getClient(config)
        try {
          await client.req(
            'DELETE',
            `/v1/sandboxes/${encodeURIComponent(sourceSandbox)}/checkpoints/${encodeURIComponent(checkpointId)}?tenant=${encodeURIComponent(client.config.tenant)}&wait_ms=10000`,
            undefined,
            30_000,
          )
        } catch (err) {
          if (!(err instanceof MaboxError && err.statusCode === 404)) {
            throw err
          }
        }
      },
    },

    volume: {
      create: async (config: ConfigWithClient, options: CreateVolumeOptions): Promise<MaboxVolume> => {
        const client = getClient(config)
        const raw = options as CreateVolumeOptions & { sizeGiB?: number; sizeMib?: number; driver?: string }
        const sizeMib =
          raw.sizeMib ??
          (raw.sizeBytes
            ? Math.max(64, Math.ceil(raw.sizeBytes / (1024 * 1024)))
            : raw.sizeGiB
              ? Math.round(raw.sizeGiB * 1024)
              : 2048)
        const res = await client.req<{ volume?: MaboxVolumeRecord } & MaboxVolumeRecord>(
          'POST',
          '/v1/volumes',
          {
            tenant: client.config.tenant,
            volume_id: options.name,
            driver: raw.driver ?? 'block_ublk',
            size_mib: sizeMib,
          },
        )
        const rec = res?.volume ?? res
        return toVolume(rec, options.name, sizeMib)
      },

      get: async (config: ConfigWithClient, volumeIdOrName: string): Promise<MaboxVolume | null> => {
        const client = getClient(config)
        try {
          const res = await client.req<{ volume?: MaboxVolumeRecord } & MaboxVolumeRecord>(
            'GET',
            `/v1/volumes/${encodeURIComponent(volumeIdOrName)}?tenant=${encodeURIComponent(client.config.tenant)}`,
          )
          const rec = res?.volume ?? res
          return toVolume(rec, volumeIdOrName)
        } catch (err) {
          if (err instanceof MaboxError && err.statusCode === 404) {
            return null
          }
          throw err
        }
      },

      list: async (config: ConfigWithClient): Promise<MaboxVolume[]> => {
        const client = getClient(config)
        const res = await client.req<{ volumes?: MaboxVolumeRecord[] }>(
          'GET',
          `/v1/volumes?tenant=${encodeURIComponent(client.config.tenant)}`,
        )
        const rows = Array.isArray(res?.volumes) ? res.volumes : []
        return rows.map((rec) => toVolume(rec, rec.volume_id))
      },

      delete: async (config: ConfigWithClient, volumeIdOrName: string): Promise<void> => {
        const client = getClient(config)
        try {
          await client.req(
            'DELETE',
            `/v1/volumes/${encodeURIComponent(volumeIdOrName)}?tenant=${encodeURIComponent(client.config.tenant)}`,
          )
        } catch (err) {
          if (!(err instanceof MaboxError && err.statusCode === 404)) {
            throw err
          }
        }
      },
    },
  },
})

export default mabox
