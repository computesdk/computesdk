import http2 from 'node:http2'
import { defineProvider } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateVolumeOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ListVolumesOptions,
  RunCommandOptions,
  Volume,
} from '@computesdk/provider'
import {
  chronovmCommandLimit,
  chronovmLifetime,
  chronovmPauseCapabilities,
  chronovmRegions,
  chronovmSizes,
  type ChronoVMConfig,
} from './metadata.js'

export { chronovmMetadata } from './metadata.js'
export type { ChronoVMConfig } from './metadata.js'

export interface ChronoVMSandbox {
  id: string
  template: string
  vcpus?: number
  memMib?: number
  createdAt: Date
  envs?: Record<string, string>
  baseUrl: string
  apiKey: string
  requestTimeoutMs: number
}

const ERR_SEP = '__CSDK_ERR_SEP_9f3c__'
const DEFAULT_REQUEST_TIMEOUT_MS = 120_000

function resolveAuth(config: ChronoVMConfig): { baseUrl: string; apiKey: string; requestTimeoutMs: number } {
  const baseUrl = (config.baseUrl ?? process.env.CHRONOVM_BASE_URL ?? 'https://chronovm.com').replace(/\/+$/, '')
  const apiKey = config.apiKey ?? process.env.CHRONOVM_API_KEY ?? ''
  if (!apiKey) {
    throw new Error('ChronoVM API key required (set apiKey or CHRONOVM_API_KEY)')
  }
  const rawTimeout = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const requestTimeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? Math.ceil(rawTimeout) : DEFAULT_REQUEST_TIMEOUT_MS
  return { baseUrl, apiKey, requestTimeoutMs }
}

const h2Sessions = new Map<string, http2.ClientHttp2Session>()

function getH2Session(origin: string): http2.ClientHttp2Session {
  const existing = h2Sessions.get(origin)
  if (existing && !existing.closed && !existing.destroyed) {
    return existing
  }
  const session = http2.connect(origin)
  session.unref()
  session.on('error', () => {
    if (h2Sessions.get(origin) === session) h2Sessions.delete(origin)
  })
  session.on('close', () => {
    if (h2Sessions.get(origin) === session) h2Sessions.delete(origin)
  })
  h2Sessions.set(origin, session)
  return session
}

async function edgeFetchH2<T = any>(
  baseUrl: string,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  const url = new URL(`${baseUrl}${path}`)
  const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
  const session = getH2Session(url.origin)
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('Aborted'))
      return
    }
    const headers: http2.OutgoingHttpHeaders = {
      ':method': method,
      ':path': `${url.pathname}${url.search}`,
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
      'user-agent': 'computesdk-chronovm/0.1.0',
    }
    if (payload) headers['content-length'] = payload.length
    const req = session.request(headers)
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    let status = 0
    const chunks: Buffer[] = []
    const onAbort = () => {
      req.close(http2.constants.NGHTTP2_CANCEL)
      done(() => reject(signal?.reason ?? new Error('Aborted')))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    req.setTimeout(timeoutMs, () => {
      req.close(http2.constants.NGHTTP2_CANCEL)
      done(() => reject(new Error(`ChronoVM request timed out after ${timeoutMs}ms`)))
    })
    req.on('response', (hdrs) => {
      status = Number(hdrs[':status'] ?? 0)
    })
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8')
      let json: any
      try {
        json = JSON.parse(text)
      } catch {
        done(() => reject(new Error(`ChronoVM HTTP ${status}: ${text.slice(0, 200)}`)))
        return
      }
      if (status < 200 || status >= 300 || json.ok === false) {
        done(() => reject(new Error(json.error ?? `ChronoVM HTTP ${status}`)))
        return
      }
      done(() => resolve(json as T))
    })
    req.on('error', (err) => {
      done(() => reject(err))
    })
    if (payload) req.end(payload)
    else req.end()
  })
}

async function edgeFileH2(
  baseUrl: string,
  apiKey: string,
  method: 'PUT' | 'GET' | 'DELETE',
  vmId: string,
  filePath: string,
  payload?: Buffer,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<Buffer> {
  const url = new URL(`${baseUrl}/edge/v1/sandboxes/${encodeURIComponent(vmId)}/files?path=${encodeURIComponent(filePath)}`)
  if (!baseUrl.startsWith('https://')) {
    const res = await fetch(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        ...(payload ? { 'Content-Type': 'application/octet-stream' } : {}),
        'User-Agent': 'computesdk-chronovm/0.1.0',
      },
      body: payload ? new Uint8Array(payload) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    const buf = Buffer.from(await res.arrayBuffer())
    if (!res.ok) throw new Error(`ChronoVM File API HTTP ${res.status}: ${buf.toString('utf8', 0, 200)}`)
    return buf
  }
  const session = getH2Session(url.origin)
  return new Promise<Buffer>((resolve, reject) => {
    const headers: http2.OutgoingHttpHeaders = {
      ':method': method,
      ':path': `${url.pathname}${url.search}`,
      authorization: `Bearer ${apiKey}`,
      'user-agent': 'computesdk-chronovm/0.1.0',
    }
    if (payload) {
      headers['content-type'] = 'application/octet-stream'
      headers['content-length'] = payload.length
    }
    const req = session.request(headers)
    let settled = false
    const done = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
    }
    let status = 0
    const chunks: Buffer[] = []
    req.setTimeout(timeoutMs, () => {
      req.close(http2.constants.NGHTTP2_CANCEL)
      done(() => reject(new Error(`ChronoVM File API timed out after ${timeoutMs}ms`)))
    })
    req.on('response', (hdrs) => {
      status = Number(hdrs[':status'] ?? 0)
    })
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      const buf = Buffer.concat(chunks)
      if (status < 200 || status >= 300) {
        done(() => reject(new Error(`ChronoVM File API HTTP ${status}: ${buf.toString('utf8', 0, 200)}`)))
        return
      }
      done(() => resolve(buf))
    })
    req.on('error', (err) => done(() => reject(err)))
    if (payload) req.end(payload)
    else req.end()
  })
}

function isChronoFsPath(p: string): boolean {
  if (!p || p.includes('..')) return false
  return !p.startsWith('/') || p.startsWith('/workspace/') || p.startsWith('/chronofs/')
}

async function edgeFetch<T = any>(
  baseUrl: string,
  apiKey: string,
  method: string,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  timeoutMs: number = DEFAULT_REQUEST_TIMEOUT_MS,
): Promise<T> {
  // Multiplex HTTPS traffic over HTTP/2 so Burst-32/64 TTI stays <150 ms over public internet!
  if (baseUrl.startsWith('https://')) {
    return edgeFetchH2<T>(baseUrl, apiKey, method, path, body, signal, timeoutMs)
  }
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      'User-Agent': 'computesdk-chronovm/0.1.0',
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: combinedSignal,
  })
  const text = await res.text()
  let json: any
  try {
    json = JSON.parse(text)
  } catch {
    throw new Error(`ChronoVM HTTP ${res.status}: ${text.slice(0, 200)}`)
  }
  if (!res.ok || json.ok === false) {
    throw new Error(json.error ?? `ChronoVM HTTP ${res.status}`)
  }
  return json as T
}

function sq(val: string): string {
  return `'${val.replace(/'/g, "'\\''")}'`
}

function buildWrappedCommand(
  command: string,
  baseEnvs?: Record<string, string>,
  options?: RunCommandOptions,
): { cmd: string; splitStderr: boolean; timeoutSecs: number } {
  const mergedEnv = { ...(baseEnvs ?? {}), ...(options?.env ?? {}) }
  const envPrefix = Object.entries(mergedEnv)
    .map(([k, v]) => {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) {
        throw new Error(`Invalid environment variable name: ${JSON.stringify(k)}`)
      }
      return `export ${k}=${sq(v)}`
    })
    .join('; ')

  let inner = command
  if (options?.cwd) {
    inner = `cd ${sq(options.cwd)} && ${inner}`
  }
  if (envPrefix) {
    inner = `${envPrefix}; ${inner}`
  }
  if (options?.background) {
    return {
      cmd: `nohup sh -c ${sq(inner)} >/dev/null 2>&1 </dev/null &`,
      splitStderr: false,
      timeoutSecs: 15,
    }
  }
  const timeoutMs = options?.timeout ?? 120_000
  const timeoutSecs = Math.max(1, Math.min(600, Math.ceil(timeoutMs / 1000)))
  const timedInner = options?.timeout
    ? `timeout -s KILL ${Math.max(1, Math.ceil(timeoutMs / 1000))} sh -c ${sq(inner)}`
    : `sh -c ${sq(inner)}`

  // Single-RPC stdout/stderr separation with zero extra network round-trips!
  const wrapped = `__ef=/tmp/.ce_$$; (${timedInner}) 2>"$__ef"; __rc=$?; printf '${ERR_SEP}'; cat "$__ef" 2>/dev/null; rm -f "$__ef"; exit $__rc`
  return { cmd: wrapped, splitStderr: true, timeoutSecs: Math.min(600, timeoutSecs + 5) }
}

export const chronovm = defineProvider<ChronoVMSandbox, ChronoVMConfig>({
  name: 'chronovm',
  regions: chronovmRegions,
  sizes: chronovmSizes,
  methods: {
    instances: {
      lifetime: chronovmLifetime,
      commandLimit: chronovmCommandLimit,
      create: async (config: ChronoVMConfig, options?: CreateInstanceOptions) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const vcpus = Math.max(1, Math.min(8, Math.ceil((options as any)?.vcpus ?? config.vcpus ?? 1)))
        const memMib = Math.max(256, Math.min(16384, Math.ceil((options as any)?.memMib ?? (options as any)?.memoryMiB ?? config.memMib ?? 2048)))
        const template =
          options?.snapshotId ??
          (options as any)?.templateId ??
          config.template ??
          (vcpus >= 6 || memMib > 8192 ? 'smp-8vcpu' : vcpus >= 2 || memMib > 2048 ? 'smp-4vcpu' : 'base')

        const reqBody: Record<string, unknown> = { template, vcpus, mem_mib: memMib }
        const rawVols = (options as any)?.volumes
        let requestedMountPath: string | undefined
        if (Array.isArray(rawVols) && rawVols.length > 0) {
          if (rawVols.length > 1) {
            throw new Error(`ChronoVM supports at most 1 attached volume per sandbox (received ${rawVols.length})`)
          }
          const first = rawVols[0]
          const volRef = typeof first?.volume === 'string' ? first.volume : first?.volume?.id ?? first?.volume?.name ?? first?.id ?? first?.name
          if (typeof volRef === 'string' && volRef.length >= 2) {
            reqBody.volume_id = volRef
            if (typeof first?.mountPath === 'string' && first.mountPath.startsWith('/')) {
              requestedMountPath = first.mountPath.replace(/\/+$/, '')
            }
          }
        }
        const imgOpt = (options as any)?.image
        if (typeof imgOpt === 'string' && imgOpt.length > 0) {
          reqBody.oci_image = imgOpt
        } else if (imgOpt && typeof imgOpt.name === 'string' && imgOpt.name.length > 0) {
          reqBody.oci_image = imgOpt.name
        }

        const res = await edgeFetch<any>(
          baseUrl,
          apiKey,
          'POST',
          '/edge/v1/sandboxes',
          reqBody,
          options?.signal,
          requestTimeoutMs,
        )
        const id = String(res.vm_id)
        if (requestedMountPath && requestedMountPath !== '/workspace/vol') {
          try {
            const bindRes = await edgeFetch<any>(
              baseUrl,
              apiKey,
              'POST',
              `/edge/v1/sandboxes/${encodeURIComponent(id)}/exec`,
              {
                cmd: `mkdir -p ${sq(requestedMountPath)} && mount --bind /workspace/vol ${sq(requestedMountPath)}`,
                timeout_secs: 15,
              },
              options?.signal,
              Math.min(requestTimeoutMs, 30_000),
            )
            const rc = typeof bindRes?.daemon?.exit_code === 'number' ? bindRes.daemon.exit_code : bindRes?.daemon?.ok ? 0 : 1
            if (rc !== 0) {
              throw new Error(`Failed to bind-mount volume at ${requestedMountPath} (exit ${rc}): ${String(bindRes?.daemon?.clean_stdout ?? '').slice(0, 200)}`)
            }
          } catch (err) {
            await edgeFetch(baseUrl, apiKey, 'POST', `/edge/v1/sandboxes/${encodeURIComponent(id)}/stop`, {}, undefined, 15_000).catch(() => {})
            throw err
          }
        }
        const sandbox: ChronoVMSandbox = {
          id,
          template,
          vcpus,
          memMib,
          createdAt: new Date(),
          envs: options?.envs,
          baseUrl,
          apiKey,
          requestTimeoutMs,
        }
        return { instance: sandbox, instanceId: id }
      },

      getById: async (config: ChronoVMConfig, instanceId: string) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const res = await edgeFetch<any>(baseUrl, apiKey, 'GET', '/edge/v1/sandboxes', undefined, undefined, requestTimeoutMs)
        const found = (res.sandboxes ?? []).find(
          (s: any) =>
            (s.status === 'running' || s.status === 'sleeping') &&
            (s.vm_name === instanceId ||
              s.sandbox_id === instanceId ||
              (typeof s.vm_name === 'string' && s.vm_name.endsWith(`--${instanceId}`))),
        )
        if (!found) return null
        return {
          instanceId,
          instance: {
            id: instanceId,
            template: found.template ?? 'base',
            ...(typeof found.vcpus === 'number' ? { vcpus: found.vcpus } : {}),
            ...(typeof found.mem_mib === 'number' ? { memMib: found.mem_mib } : {}),
            createdAt: new Date(found.created_at ?? Date.now()),
            baseUrl,
            apiKey,
            requestTimeoutMs,
          },
        }
      },

      list: async (config: ChronoVMConfig) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const res = await edgeFetch<any>(baseUrl, apiKey, 'GET', '/edge/v1/sandboxes', undefined, undefined, requestTimeoutMs)
        return (res.sandboxes ?? [])
          .filter((s: any) => s.status === 'running' || s.status === 'sleeping')
          .map((s: any) => {
            const rawName = String(s.vm_name ?? s.sandbox_id)
            const id = rawName.includes('--') ? rawName.split('--').slice(1).join('--') : rawName
            return {
              instanceId: id,
              instance: {
                id,
                template: s.template ?? 'base',
                ...(typeof s.vcpus === 'number' ? { vcpus: s.vcpus } : {}),
                ...(typeof s.mem_mib === 'number' ? { memMib: s.mem_mib } : {}),
                createdAt: new Date(s.created_at ?? Date.now()),
                baseUrl,
                apiKey,
                requestTimeoutMs,
              },
            }
          })
      },

      destroy: async (config: ChronoVMConfig, instanceId: string) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        await edgeFetch(baseUrl, apiKey, 'POST', `/edge/v1/sandboxes/${encodeURIComponent(instanceId)}/stop`, {}, undefined, requestTimeoutMs).catch(() => {})
      },

      runCommand: async (
        sandbox: ChronoVMSandbox,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        const t0 = Date.now()
        const { cmd, splitStderr, timeoutSecs } = buildWrappedCommand(command, sandbox.envs, options)
        const reqTimeoutMs = Math.max(sandbox.requestTimeoutMs, (timeoutSecs + 15) * 1000)
        const res = await edgeFetch<any>(
          sandbox.baseUrl,
          sandbox.apiKey,
          'POST',
          `/edge/v1/sandboxes/${encodeURIComponent(sandbox.id)}/exec`,
          { cmd, timeout_secs: timeoutSecs },
          undefined,
          reqTimeoutMs,
        )
        const d = res.daemon ?? {}
        const rawClean: string = typeof d.clean_stdout === 'string' ? d.clean_stdout : String(d.stdout ?? '')
        let stdout = rawClean
        let stderr = ''
        if (splitStderr) {
          const idx = rawClean.lastIndexOf(ERR_SEP)
          if (idx >= 0) {
            stdout = rawClean.slice(0, idx)
            stderr = rawClean.slice(idx + ERR_SEP.length)
          }
        }
        const exitCode = typeof d.exit_code === 'number' ? d.exit_code : d.ok ? 0 : 1
        if (stdout) options?.onStdout?.(stdout)
        if (stderr) options?.onStderr?.(stderr)
        return {
          stdout,
          stderr,
          exitCode,
          durationMs: Date.now() - t0,
        }
      },

      getInfo: async (sandbox: ChronoVMSandbox): Promise<InstanceInfo> => ({
        id: sandbox.id,
        provider: 'chronovm',
        status: 'running',
        createdAt: sandbox.createdAt,
        timeout: 0,
        metadata: {
          template: sandbox.template,
          ...(sandbox.vcpus !== undefined ? { vcpus: sandbox.vcpus } : {}),
          ...(sandbox.memMib !== undefined ? { memMib: sandbox.memMib } : {}),
        },
      }),

      getUrl: async (sandbox: ChronoVMSandbox, options: { port: number; protocol?: string }) => {
        const proto = options.protocol ?? 'https'
        const host = sandbox.baseUrl.replace(/^https?:\/\//, '')
        return `${proto}://${host}/edge/app/${options.port}-${encodeURIComponent(sandbox.id)}/`
      },

      getInstance: (sandbox: ChronoVMSandbox) => sandbox,

      pause: async (sandbox: ChronoVMSandbox): Promise<void> => {
        await edgeFetch(sandbox.baseUrl, sandbox.apiKey, 'POST', `/edge/v1/sandboxes/${encodeURIComponent(sandbox.id)}/sleep`, {}, undefined, sandbox.requestTimeoutMs)
      },

      resume: async (sandbox: ChronoVMSandbox): Promise<void> => {
        await edgeFetch(sandbox.baseUrl, sandbox.apiKey, 'POST', `/edge/v1/sandboxes/${encodeURIComponent(sandbox.id)}/wake`, {}, undefined, sandbox.requestTimeoutMs)
      },

      pauseCapabilities: chronovmPauseCapabilities,

      filesystem: {
        readFile: async (sandbox, path, run) => {
          if (isChronoFsPath(path)) {
            const buf = await edgeFileH2(sandbox.baseUrl, sandbox.apiKey, 'GET', sandbox.id, path, undefined, sandbox.requestTimeoutMs)
            return buf.toString('utf8')
          }
          const r = await run(sandbox, `cat ${sq(path)}`)
          if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `ENOENT: ${path}`)
          return r.stdout
        },
        writeFile: async (sandbox, path, content, run) => {
          if (isChronoFsPath(path)) {
            const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
            await edgeFileH2(sandbox.baseUrl, sandbox.apiKey, 'PUT', sandbox.id, path, buf, sandbox.requestTimeoutMs)
            return
          }
          const b64 = Buffer.from(content, 'utf8').toString('base64')
          const r = await run(sandbox, `mkdir -p "$(dirname ${sq(path)})" && printf '%s' ${sq(b64)} | base64 -d > ${sq(path)}`)
          if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `Cannot write ${path}`)
        },
        mkdir: async (sandbox, path, run) => {
          const target = !path.startsWith('/') ? `/workspace/${path}` : path
          const r = await run(sandbox, `mkdir -p ${sq(target)}`)
          if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `Cannot mkdir ${path}`)
        },
        readdir: async (sandbox, path, run): Promise<FileEntry[]> => {
          const target = !path.startsWith('/') ? `/workspace/${path}` : path
          const r = await run(
            sandbox,
            `for f in ${sq(target)}/* ${sq(target)}/.*; do [ -e "$f" ] || continue; n="$(basename "$f")"; [ "$n" = "." ] || [ "$n" = ".." ] && continue; if [ -d "$f" ]; then t=d; else t=f; fi; sz=$(wc -c < "$f" 2>/dev/null || echo 0); printf '%s\\t%s\\t%s\\n' "$t" "$sz" "$n"; done`,
          )
          if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `Cannot readdir ${path}`)
          return r.stdout
            .split('\n')
            .filter(Boolean)
            .map((line) => {
              const [t, sz, ...rest] = line.split('\t')
              return {
                name: rest.join('\t'),
                type: t === 'd' ? 'directory' : 'file',
                size: Number.parseInt(sz, 10) || 0,
                modified: new Date(),
              }
            })
        },
        exists: async (sandbox, path, run) => {
          const target = !path.startsWith('/') ? `/workspace/${path}` : path
          const r = await run(sandbox, `test -e ${sq(target)}`)
          return r.exitCode === 0
        },
        remove: async (sandbox, path, run) => {
          if (isChronoFsPath(path)) {
            await edgeFileH2(sandbox.baseUrl, sandbox.apiKey, 'DELETE', sandbox.id, path, undefined, sandbox.requestTimeoutMs)
            return
          }
          const r = await run(sandbox, `rm -rf ${sq(path)}`)
          if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `Cannot remove ${path}`)
        },
      },
    },

    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: true,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'immediate',
      },
      create: async (config: ChronoVMConfig, instanceId: string, options?: CreateSnapshotOptions) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const ckptId = (options?.name ?? `snap-${Date.now().toString(36)}`).replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 44)
        const res = await edgeFetch<any>(
          baseUrl,
          apiKey,
          'POST',
          `/edge/v1/sandboxes/${encodeURIComponent(instanceId)}/checkpoint`,
          { ckpt_id: ckptId },
          undefined,
          requestTimeoutMs,
        )
        const id = String(res.daemon?.ckpt_id ?? ckptId)
        return {
          id,
          name: id,
          status: 'ready' as const,
          createdAt: new Date(),
          metadata: { sourceInstanceId: instanceId, merkleRoot: res.daemon?.merkle_root },
        }
      },
      list: async (config: ChronoVMConfig, _options?: ListSnapshotsOptions) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const res = await edgeFetch<any>(baseUrl, apiKey, 'GET', '/edge/v1/snapshots', undefined, undefined, requestTimeoutMs)
        return (res.snapshots ?? []).map((s: any) => ({
          id: String(s.id),
          name: String(s.id),
          status: 'ready' as const,
          createdAt: new Date(),
          metadata: { merkleRoot: s.merkle_root, vcpus: s.vcpus },
        }))
      },
      delete: async (config: ChronoVMConfig, snapshotId: string) => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        await edgeFetch(baseUrl, apiKey, 'DELETE', `/edge/v1/snapshots/${encodeURIComponent(snapshotId)}`, undefined, undefined, requestTimeoutMs).catch(() => {})
      },
    },

    volume: {
      create: async (config: ChronoVMConfig, options: CreateVolumeOptions): Promise<Volume> => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const safeName = (options.name || `vol-${Date.now().toString(36)}`)
          .toLowerCase()
          .replace(/[^a-z0-9_-]/g, '-')
          .slice(0, 48)
        const sizeMib = options.sizeGb
          ? Math.max(64, Math.min(10240, Math.ceil(options.sizeGb * 1024)))
          : options.sizeBytes
            ? Math.max(64, Math.min(10240, Math.ceil(options.sizeBytes / (1024 * 1024))))
            : 4096
        const res = await edgeFetch<any>(baseUrl, apiKey, 'POST', '/edge/v1/volumes', {
          name: safeName,
          size_mib: sizeMib,
        }, undefined, requestTimeoutMs)
        const id = String(res.volume_id ?? safeName)
        return {
          id,
          name: String(res.name ?? safeName),
          sizeBytes: Number(res.size_mib ?? sizeMib) * 1024 * 1024,
          region: 'us-east',
          createdAt: new Date(),
          metadata: { mountPath: res.mount_path ?? '/workspace/vol' },
        }
      },

      get: async (config: ChronoVMConfig, volumeIdOrName: string): Promise<Volume | null> => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const res = await edgeFetch<any>(baseUrl, apiKey, 'GET', '/edge/v1/volumes', undefined, undefined, requestTimeoutMs)
        const found = (res.volumes ?? []).find(
          (v: any) => v.volume_id === volumeIdOrName || v.name === volumeIdOrName,
        )
        if (!found) return null
        return {
          id: String(found.volume_id),
          name: String(found.name),
          sizeBytes: Number(found.size_mib ?? 4096) * 1024 * 1024,
          region: 'us-east',
          createdAt: new Date(),
          metadata: { mountPath: found.mount_path ?? '/workspace/vol' },
        }
      },

      list: async (config: ChronoVMConfig, options?: ListVolumesOptions): Promise<Volume[]> => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        const res = await edgeFetch<any>(baseUrl, apiKey, 'GET', '/edge/v1/volumes', undefined, undefined, requestTimeoutMs)
        const rows = (res.volumes ?? []) as any[]
        return rows.slice(0, options?.limit ?? rows.length).map((v) => ({
          id: String(v.volume_id),
          name: String(v.name),
          sizeBytes: Number(v.size_mib ?? 4096) * 1024 * 1024,
          region: 'us-east',
          createdAt: new Date(),
          metadata: { mountPath: v.mount_path ?? '/workspace/vol' },
        }))
      },

      delete: async (config: ChronoVMConfig, volumeIdOrName: string): Promise<void> => {
        const { baseUrl, apiKey, requestTimeoutMs } = resolveAuth(config)
        await edgeFetch(
          baseUrl,
          apiKey,
          'DELETE',
          `/edge/v1/volumes/${encodeURIComponent(volumeIdOrName)}`,
          undefined,
          undefined,
          requestTimeoutMs,
        ).catch((err) => {
          if (!String(err?.message ?? err).includes('VOLUME_NOT_FOUND')) throw err
        })
      },
    },
  },
})
