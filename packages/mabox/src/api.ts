/**
 * Mabox HTTP/HTTPS keep-alive client covering both the Control Plane (`/v1/*`)
 * and the zero-DB Edge Data Plane (`/_mabox/agent/*`), including RFC 9110
 * striped Range downloads, binary file uploads, Golden Snapshot profile
 * discovery, and non-blocking OCI template materialization.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'

import {
  MABOX_DEFAULT_LIFETIME_MS,
  MABOX_MAX_LIFETIME_MS,
  type MaboxConfig,
} from './metadata'

export const DEFAULT_API_URL = 'https://api.mabox.dev'
export const DEFAULT_TENANT = 'default'
export const DEFAULT_IMAGE_REF = '/mnt/mabox/artifacts/dev-rootfs.ext4'
export const DEFAULT_VCPU = 2
export const DEFAULT_MEM_MIB = 2048

export const SNAPSHOT_ID_SEPARATOR = '::'
export const EDGE_INLINE_WRITE_MAX_BYTES = 256 * 1024
export const EDGE_ARCHIVE_MAX_BYTES = 250 * 1024 * 1024
export const DEFAULT_MAX_JSON_RESPONSE_BYTES = 64 * 1024 * 1024
export const EDGE_READ_PAGE_BYTES = 512 * 1024
export const SHELL_CHUNK_RAW_BYTES = 48 * 1024

export class MaboxError extends Error {
  constructor(
    message: string,
    readonly statusCode?: number,
  ) {
    super(message)
    this.name = 'MaboxError'
  }
}

export interface MaboxSandboxRecord {
  sandbox: string
  tenant?: string
  observed?: string
  assigned_node?: string | null
  revision?: number
  created_at_unix_ms?: number
  spec?: {
    image_ref?: string
    vcpu_count?: number
    memory_mib?: number
    disk_size_mib?: number
    hard_ttl_ms?: number
  }
  metadata?: Record<string, unknown>
}

export interface MaboxVolumeRecord {
  volume_id: string
  tenant?: string
  driver?: string
  size_mib?: number
  created_at_unix_ms?: number
  status?: string
}

export interface MaboxCheckpointRecord {
  checkpoint_id?: string
  id?: string
  created_at_unix_ms?: number
  metadata?: Record<string, unknown>
  remote_state?: { state?: string; reason?: string } | null
}

export interface MaboxOperationResponse {
  operation_id?: string
  operation?: {
    phase?: string
    error?: string
  }
  sandbox?: MaboxSandboxRecord
}

export interface MaboxExecResult {
  exit_code?: number
  stdout?: number[]
  stderr?: number[]
  stdout_text?: string
  stderr_text?: string
  error?: string
  timed_out?: boolean
}

export interface ResolvedMaboxConfig {
  apiUrl: string
  edgeUrl?: string
  previewDomain?: string
  apiKey: string
  tenant: string
  imageRef: string
  profile?: string
  daxProfile?: string
  profilesJson?: string
  profileMap?: Record<string, string>
  profileMapRaw?: string
  ociMode: 'template' | 'direct'
  nodeIds: string[]
  defaultVcpu: number
  defaultMemMib: number
  cpuBurstVcpus?: number
  waitSnapshotDurable: boolean
  caFile?: string
  clientCertFile?: string
  clientKeyFile?: string
  maxJsonResponseBytes: number
  maxFileDownloadBytes: number
}

export function encodeSnapshotId(sourceSandbox: string, checkpointId: string): string {
  return `${sourceSandbox}${SNAPSHOT_ID_SEPARATOR}${checkpointId}`
}

export function decodeSnapshotId(snapshotId: string): {
  sourceSandbox: string
  checkpointId?: string
} {
  const idx = snapshotId.indexOf(SNAPSHOT_ID_SEPARATOR)
  if (idx > 0) {
    const sourceSandbox = snapshotId.slice(0, idx)
    const checkpointId = snapshotId.slice(idx + SNAPSHOT_ID_SEPARATOR.length)
    if (sourceSandbox && checkpointId) {
      return { sourceSandbox, checkpointId }
    }
  }
  return { sourceSandbox: snapshotId }
}

export function normalizeShapeKey(rawKey: string): string | undefined {
  const trimmed = rawKey.trim().toLowerCase()
  const xMatch = /^(\d+)\s*x\s*(\d+)$/.exec(trimmed)
  if (xMatch) {
    return `${Number(xMatch[1])}x${Number(xMatch[2])}`
  }
  const cgMatch = /^(\d+)c\s*\/?\s*(\d+)(g|gb|gib|m|mb|mib)$/.exec(trimmed)
  if (cgMatch) {
    const vcpu = Number(cgMatch[1])
    const val = Number(cgMatch[2])
    const unit = cgMatch[3]
    const memMib = unit.startsWith('g') ? val * 1024 : val
    return `${vcpu}x${memMib}`
  }
  return undefined
}

export function parseProfileShapeMap(
  profilesJson?: string,
  profileMapRaw?: string,
  explicitMap?: Record<string, string>,
): Map<string, string> {
  const out = new Map<string, string>()
  if (profilesJson && profilesJson.trim()) {
    try {
      const parsed: unknown = JSON.parse(profilesJson)
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue
          const rec = item as Record<string, unknown>
          const name = typeof rec.name === 'string' ? rec.name.trim() : ''
          const vcpu = Number(rec.default_vcpu_count ?? rec.vcpu_count)
          const memMib = Number(rec.default_memory_mib ?? rec.memory_mib)
          if (name && Number.isFinite(vcpu) && vcpu > 0 && Number.isFinite(memMib) && memMib > 0) {
            const key = `${vcpu}x${memMib}`
            if (!out.has(key) || rec.golden_snapshot) {
              out.set(key, name)
            }
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          const norm = normalizeShapeKey(k)
          if (norm && typeof v === 'string' && v.trim()) {
            out.set(norm, v.trim())
          }
        }
      }
    } catch {
      // Ignore malformed overlay; live `/v1/profiles` discovery still works.
    }
  }
  if (profileMapRaw && profileMapRaw.trim()) {
    for (const pair of profileMapRaw.split(',')) {
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const norm = normalizeShapeKey(pair.slice(0, eq))
      const prof = pair.slice(eq + 1).trim()
      if (norm && prof) {
        out.set(norm, prof)
      }
    }
  }
  if (explicitMap) {
    for (const [k, v] of Object.entries(explicitMap)) {
      const norm = normalizeShapeKey(k)
      if (norm && v.trim()) {
        out.set(norm, v.trim())
      }
    }
  }
  return out
}

export function deriveOciTemplateId(imageRef: string, vcpu: number, memMib: number): string {
  const normalized = imageRef.trim().replace(/^oci:\/\//i, '')
  const slug = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  const hash = crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 8)
  return `oci-${slug || 'img'}-${hash}-${vcpu}c-${memMib}m`
}

/** Build a POSIX USTAR 512-byte header for a single regular file entry. */
export function buildSingleFileTarHeader(fileName: string, fileSize: number, mode = 0o644): Buffer {
  const nameBytes = Buffer.from(fileName, 'utf8')
  if (nameBytes.length === 0 || nameBytes.length > 100) {
    throw new Error(`USTAR tar filename length ${nameBytes.length} out of bounds (1..100): ${fileName}`)
  }
  const header = Buffer.alloc(512, 0)
  nameBytes.copy(header, 0)
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 8, 'ascii')
  header.write('0000000\0', 108, 8, 'ascii')
  header.write('0000000\0', 116, 8, 'ascii')
  header.write(`${fileSize.toString(8).padStart(11, '0')}\0`, 124, 12, 'ascii')
  const mtime = Math.floor(Date.now() / 1000)
  header.write(`${mtime.toString(8).padStart(11, '0')}\0`, 136, 12, 'ascii')
  header.fill(0x20, 148, 156)
  header[156] = 0x30 // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii')
  header.write('00', 263, 2, 'ascii')
  let sum = 0
  for (let i = 0; i < 512; i += 1) {
    sum += header[i]
  }
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii')
  return header
}

/** Extract the first regular file payload from an uncompressed POSIX/GNU/PAX tar buffer. */
export function extractSingleFileFromTar(tarBuf: Buffer): Buffer {
  let offset = 0
  let paxSize: number | undefined
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512)
    let allZero = true
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false
        break
      }
    }
    if (allZero) break

    const typeFlag = String.fromCharCode(header[156])
    const sizeRaw = header.subarray(124, 136).toString('ascii').replace(/\0.*$/, '').trim()
    const headerSize = sizeRaw ? Number.parseInt(sizeRaw, 8) : 0
    const dataStart = offset + 512
    const entrySize = Number.isFinite(headerSize) && headerSize >= 0 ? headerSize : 0
    const paddedSize = Math.ceil(entrySize / 512) * 512

    if (typeFlag === 'x' || typeFlag === 'g') {
      const paxText = tarBuf.subarray(dataStart, dataStart + entrySize).toString('utf8')
      for (const line of paxText.split('\n')) {
        const sp = line.indexOf(' ')
        if (sp <= 0) continue
        const kv = line.slice(sp + 1)
        if (kv.startsWith('size=')) {
          const parsed = Number(kv.slice(5))
          if (Number.isFinite(parsed) && parsed >= 0) paxSize = parsed
        }
      }
      offset = dataStart + paddedSize
      continue
    }
    if (typeFlag === 'L' || typeFlag === 'K') {
      offset = dataStart + paddedSize
      continue
    }
    if (typeFlag === '0' || typeFlag === '\0') {
      const finalSize = paxSize ?? entrySize
      if (dataStart + finalSize > tarBuf.length) {
        throw new Error(`Truncated tar entry: expected ${finalSize} bytes, have ${tarBuf.length - dataStart}`)
      }
      return tarBuf.subarray(dataStart, dataStart + finalSize)
    }
    offset = dataStart + paddedSize
  }
  throw new Error('No regular file entry found in downloaded tar archive')
}

export function isTransientTransportError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  if (msg.includes('exec_timed_out')) return false
  return (
    msg.includes('HTTP 502') ||
    msg.includes('HTTP 503') ||
    msg.includes('HTTP 504') ||
    msg.includes('vsock') ||
    msg.includes('Broken pipe') ||
    msg.includes('Connection reset') ||
    msg.includes('ECONNRESET') ||
    msg.includes('socket hang up')
  )
}

function isInsecureRemoteUrl(rawUrl: string): boolean {
  const parsed = new URL(rawUrl)
  return (
    parsed.protocol !== 'https:' &&
    !['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)
  )
}

export function clampHardTtlMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return MABOX_DEFAULT_LIFETIME_MS
  }
  return Math.min(MABOX_MAX_LIFETIME_MS, Math.max(5_000, Math.round(timeoutMs)))
}

export function resolveConfig(config: MaboxConfig = {}): ResolvedMaboxConfig {
  const env = typeof process !== 'undefined' ? process.env : {}
  const apiKey = (config.apiKey ?? env.MABOX_API_KEY ?? env.MABOX_CONTROL_API_TOKEN ?? '').trim()
  if (!apiKey) {
    throw new Error(
      'Missing Mabox API key. Provide `apiKey` in config or set MABOX_API_KEY (or MABOX_CONTROL_API_TOKEN) in your environment.',
    )
  }

  const rawApiUrl = (config.apiUrl ?? env.MABOX_API_URL ?? env.MABOX_CONTROL_URL ?? DEFAULT_API_URL)
    .trim()
    .replace(/\/+$/, '')
  if (isInsecureRemoteUrl(rawApiUrl)) {
    throw new Error(`Refusing to send Mabox bearer token over cleartext HTTP to non-loopback host: ${rawApiUrl}`)
  }

  const disableEdge = (env.MABOX_DISABLE_EDGE ?? '').toLowerCase() === 'true'
  const parsedBase = new URL(rawApiUrl)
  let edgeUrl = (config.edgeUrl ?? env.MABOX_EDGE_URL ?? '').trim().replace(/\/+$/, '') || undefined
  if (!edgeUrl && !disableEdge && parsedBase.port !== '8443') {
    edgeUrl = rawApiUrl
  }
  if (edgeUrl && isInsecureRemoteUrl(edgeUrl)) {
    throw new Error(`Refusing to send Mabox bearer token over cleartext HTTP to non-loopback Edge host: ${edgeUrl}`)
  }

  const rawProfile = config.profile !== undefined ? config.profile : (env.MABOX_PROFILE ?? 'default')
  const profile = rawProfile.trim() || undefined

  const envNodes = (env.MABOX_NODE_IDS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)

  const defaultVcpu = config.defaultVcpu ?? (Number(env.MABOX_DEFAULT_VCPU) || DEFAULT_VCPU)
  const defaultMemMib = config.defaultMemMib ?? (Number(env.MABOX_DEFAULT_MEM_MIB) || DEFAULT_MEM_MIB)
  const rawBurst = config.cpuBurstVcpus ?? Number(env.MABOX_CPU_BURST_VCPUS ?? '')
  const cpuBurstVcpus = Number.isFinite(rawBurst) && rawBurst >= 1 ? Math.round(rawBurst) : undefined

  const rawOciMode = (config.ociMode ?? env.MABOX_OCI_MODE ?? 'template').trim().toLowerCase()

  return {
    apiUrl: rawApiUrl,
    edgeUrl,
    previewDomain: (config.previewDomain ?? env.MABOX_PREVIEW_DOMAIN ?? '').trim() || undefined,
    apiKey,
    tenant: (config.tenant ?? env.MABOX_TENANT ?? DEFAULT_TENANT).trim() || DEFAULT_TENANT,
    imageRef: (config.imageRef ?? env.MABOX_IMAGE_REF ?? DEFAULT_IMAGE_REF).trim(),
    profile,
    daxProfile: (config.daxProfile ?? env.MABOX_DAX_PROFILE ?? '').trim() || undefined,
    profilesJson: config.profilesJson ?? env.MABOX_PROFILES_JSON,
    profileMap: config.profileMap,
    profileMapRaw: env.MABOX_PROFILE_MAP,
    ociMode: rawOciMode === 'direct' ? 'direct' : 'template',
    nodeIds: config.nodeIds ?? envNodes,
    defaultVcpu,
    defaultMemMib,
    cpuBurstVcpus,
    waitSnapshotDurable:
      config.waitSnapshotDurable ?? (env.MABOX_WAIT_SNAPSHOT_DURABLE ?? '').toLowerCase() === 'true',
    caFile: config.caFile ?? env.MABOX_TLS_CA_FILE,
    clientCertFile: config.clientCertFile ?? env.MABOX_TLS_CLIENT_CERT_FILE,
    clientKeyFile: config.clientKeyFile ?? env.MABOX_TLS_CLIENT_KEY_FILE,
    maxJsonResponseBytes:
      config.maxResponseBytes !== undefined && Number.isFinite(config.maxResponseBytes) && config.maxResponseBytes > 0
        ? Math.floor(config.maxResponseBytes)
        : DEFAULT_MAX_JSON_RESPONSE_BYTES,
    maxFileDownloadBytes:
      config.maxResponseBytes !== undefined && Number.isFinite(config.maxResponseBytes) && config.maxResponseBytes > 0
        ? Math.floor(config.maxResponseBytes)
        : EDGE_ARCHIVE_MAX_BYTES,
  }
}

export class MaboxHttpClient {
  readonly config: ResolvedMaboxConfig
  private readonly baseUrl: URL
  private readonly edgeBaseUrl?: URL
  private readonly agent: http.Agent | https.Agent
  private readonly edgeAgent?: http.Agent | https.Agent
  private readonly shapeProfileMap: Map<string, string>
  private discoveredProfilesPromise?: Promise<void>
  private readonly ociTemplateReadyCache = new Set<string>()
  private readonly ociTemplateBakeTriggered = new Set<string>()
  private rrCounter = 0

  constructor(config: ResolvedMaboxConfig) {
    this.config = config
    this.baseUrl = new URL(config.apiUrl)
    this.shapeProfileMap = parseProfileShapeMap(
      config.profilesJson,
      config.profileMapRaw,
      config.profileMap,
    )
    const defaultShapeKey = `${config.defaultVcpu}x${config.defaultMemMib}`
    if (config.profile && !this.shapeProfileMap.has(defaultShapeKey)) {
      this.shapeProfileMap.set(defaultShapeKey, config.profile)
    }
    if (config.daxProfile) {
      this.shapeProfileMap.set('8x16384', config.daxProfile)
    }

    const tlsOpts: https.AgentOptions = {
      keepAlive: true,
      maxSockets: 256,
      maxFreeSockets: 128,
      ca: config.caFile ? fs.readFileSync(config.caFile) : undefined,
      cert: config.clientCertFile ? fs.readFileSync(config.clientCertFile) : undefined,
      key: config.clientKeyFile ? fs.readFileSync(config.clientKeyFile) : undefined,
    }

    this.agent =
      this.baseUrl.protocol === 'https:'
        ? new https.Agent(tlsOpts)
        : new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 128 })

    if (config.edgeUrl) {
      this.edgeBaseUrl = new URL(config.edgeUrl)
      this.edgeAgent =
        this.edgeBaseUrl.protocol === 'https:'
          ? new https.Agent(tlsOpts)
          : new http.Agent({ keepAlive: true, maxSockets: 256, maxFreeSockets: 128 })
    }
  }

  get hasEdgeDataPlane(): boolean {
    return this.edgeBaseUrl !== undefined
  }

  get edgeBaseUrlString(): string {
    const target = this.edgeBaseUrl ?? this.baseUrl
    return `${target.origin}${target.pathname.replace(/\/+$/, '')}`
  }

  private joinBasePath(targetBase: URL, reqPath: string): string {
    const prefix = targetBase.pathname.replace(/\/+$/, '')
    return `${prefix}${reqPath}`
  }

  pickNodeId(): string | undefined {
    if (this.config.nodeIds.length === 0) return undefined
    const node = this.config.nodeIds[this.rrCounter % this.config.nodeIds.length]
    this.rrCounter += 1
    return node
  }

  /** Lazily discover golden-snapshot-backed shapes from live `/v1/profiles` once per client. */
  async resolveProfileForShape(vcpu: number, memMib: number): Promise<string | undefined> {
    const key = `${vcpu}x${memMib}`
    const localHit = this.shapeProfileMap.get(key)
    if (localHit) return localHit

    if (!this.discoveredProfilesPromise) {
      this.discoveredProfilesPromise = (async () => {
        try {
          const resp = await this.req<{ profiles?: Record<string, unknown>[] }>(
            'GET',
            '/v1/profiles',
            undefined,
            10_000,
          )
          const list = Array.isArray(resp?.profiles) ? resp.profiles : []
          const ordered = [...list].sort((a, b) => {
            const rank = (name: string) => (name === 'default' ? 0 : name === 'ci-runner' ? 1 : 2)
            return rank(String(a?.name ?? '')) - rank(String(b?.name ?? ''))
          })
          for (const prof of ordered) {
            if (!prof || typeof prof !== 'object' || !prof.golden_snapshot) continue
            const name = typeof prof.name === 'string' ? prof.name.trim() : ''
            const pv = Number(prof.default_vcpu_count)
            const pm = Number(prof.default_memory_mib)
            if (!name || !Number.isFinite(pv) || !Number.isFinite(pm)) continue
            const profRootfs = typeof prof.rootfs_ref === 'string' ? prof.rootfs_ref.trim() : ''
            if (profRootfs && profRootfs !== this.config.imageRef) continue
            const pkey = `${pv}x${pm}`
            if (!this.shapeProfileMap.has(pkey)) {
              this.shapeProfileMap.set(pkey, name)
            }
          }
        } catch {
          // Best-effort discovery; clusters without `/v1/profiles` fall back cleanly to cold boot.
        }
      })()
    }
    await this.discoveredProfilesPromise
    return this.shapeProfileMap.get(key)
  }

  async checkOciTemplateReady(imageRef: string, vcpu: number, memMib: number): Promise<string | undefined> {
    const baseImage = imageRef.trim().replace(/^oci:\/\//i, '')
    const templateId = deriveOciTemplateId(baseImage, vcpu, memMib)
    if (this.ociTemplateReadyCache.has(templateId)) {
      return templateId
    }
    const qs = `?tenant=${encodeURIComponent(this.config.tenant)}`
    try {
      const current = await this.req<{ status?: string }>(
        'GET',
        `/v1/templates/${encodeURIComponent(templateId)}${qs}`,
        undefined,
        10_000,
      )
      if (current?.status === 'ready') {
        this.ociTemplateReadyCache.add(templateId)
        return templateId
      }
    } catch {
      // Best-effort lookup; fall back to direct `oci://` boot.
    }
    return undefined
  }

  triggerBackgroundOciTemplateBake(imageRef: string, vcpu: number, memMib: number): void {
    const baseImage = imageRef.trim().replace(/^oci:\/\//i, '')
    const templateId = deriveOciTemplateId(baseImage, vcpu, memMib)
    if (this.ociTemplateReadyCache.has(templateId) || this.ociTemplateBakeTriggered.has(templateId)) {
      return
    }
    this.ociTemplateBakeTriggered.add(templateId)
    void this.req<{ status?: string }>(
      'POST',
      '/v1/templates',
      {
        tenant: this.config.tenant,
        template_id: templateId,
        spec: {
          base_image: baseImage,
          vcpu_count: vcpu,
          memory_mib: memMib,
          bake_snapshot: true,
          auto_prewarm: true,
        },
        build: true,
      },
      60_000,
    )
      .then((res) => {
        if (res?.status === 'ready') {
          this.ociTemplateReadyCache.add(templateId)
        }
      })
      .catch(() => {
        this.ociTemplateBakeTriggered.delete(templateId)
      })
  }

  req<T = Record<string, unknown>>(
    method: string,
    reqPath: string,
    body?: unknown,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<T> {
    return this.requestOn<T>(this.baseUrl, this.agent, method, reqPath, body, timeoutMs, signal)
  }

  edgeReq<T = Record<string, unknown>>(
    method: string,
    reqPath: string,
    body?: unknown,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!this.edgeBaseUrl || !this.edgeAgent) {
      return Promise.reject(new MaboxError('Edge data plane is not configured'))
    }
    return this.requestOn<T>(this.edgeBaseUrl, this.edgeAgent, method, reqPath, body, timeoutMs, signal)
  }

  edgeStreamUpload(
    method: string,
    reqPath: string,
    chunks: Buffer[],
    contentType = 'application/octet-stream',
    timeoutMs = 300_000,
  ): Promise<Record<string, unknown>> {
    if (!this.edgeBaseUrl || !this.edgeAgent) {
      return Promise.reject(new MaboxError('Edge data plane is not configured'))
    }
    const targetBase = this.edgeBaseUrl
    const targetAgent = this.edgeAgent
    const totalLength = chunks.reduce((acc, c) => acc + c.length, 0)

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        Accept: 'application/json',
        'Content-Type': contentType,
        'Content-Length': totalLength,
        Authorization: `Bearer ${this.config.apiKey}`,
      }
      const isHttps = targetBase.protocol === 'https:'
      const mod = isHttps ? https : http
      const request = mod.request(
        {
          hostname: targetBase.hostname,
          port: targetBase.port || (isHttps ? 443 : 80),
          path: this.joinBasePath(targetBase, reqPath),
          method,
          headers,
          agent: targetAgent,
          timeout: timeoutMs,
        },
        (res) => {
          const respChunks: Buffer[] = []
          let receivedBytes = 0
          let overflowed = false
          const limit = this.config.maxJsonResponseBytes
          res.on('data', (c: Buffer) => {
            if (overflowed) return
            receivedBytes += c.length
            if (receivedBytes > limit) {
              overflowed = true
              request.destroy(
                new MaboxError(`Response body exceeded limit of ${limit} bytes on ${method} ${reqPath}`),
              )
              return
            }
            respChunks.push(c)
          })
          res.on('end', () => {
            if (overflowed) return
            const raw = Buffer.concat(respChunks).toString('utf8')
            const code = res.statusCode ?? 0
            if (code >= 200 && code < 300) {
              try {
                resolve((raw.trim() ? JSON.parse(raw) : {}) as Record<string, unknown>)
              } catch {
                resolve({ raw })
              }
            } else {
              reject(new MaboxError(`HTTP ${code} ${method} ${reqPath}: ${raw.slice(0, 500)}`, code))
            }
          })
          res.on('error', reject)
        },
      )
      request.on('timeout', () => {
        request.destroy(new MaboxError(`Timeout after ${timeoutMs}ms on ${method} ${reqPath}`))
      })
      request.on('error', reject)
      for (const chunk of chunks) {
        if (chunk.length > 0) request.write(chunk)
      }
      request.end()
    })
  }

  private edgeDownloadRangeInto(
    reqPath: string,
    target: Buffer,
    start: number,
    endInclusive: number,
    timeoutMs: number,
  ): Promise<void> {
    if (!this.edgeBaseUrl || !this.edgeAgent) {
      return Promise.reject(new MaboxError('Edge data plane is not configured'))
    }
    const targetBase = this.edgeBaseUrl
    const targetAgent = this.edgeAgent
    const expectedLen = endInclusive - start + 1

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        Accept: 'application/octet-stream, */*',
        Range: `bytes=${start}-${endInclusive}`,
        Authorization: `Bearer ${this.config.apiKey}`,
      }
      const isHttps = targetBase.protocol === 'https:'
      const mod = isHttps ? https : http
      const request = mod.request(
        {
          hostname: targetBase.hostname,
          port: targetBase.port || (isHttps ? 443 : 80),
          path: this.joinBasePath(targetBase, reqPath),
          method: 'GET',
          headers,
          agent: targetAgent,
          timeout: timeoutMs,
        },
        (res) => {
          const code = res.statusCode ?? 0
          if (code !== 206) {
            const errChunks: Buffer[] = []
            res.on('data', (c: Buffer) => errChunks.push(c))
            res.on('end', () => {
              reject(
                new MaboxError(
                  `HTTP ${code} Range GET ${reqPath} (${start}-${endInclusive}): ${Buffer.concat(errChunks).toString('utf8').slice(0, 300)}`,
                  code,
                ),
              )
            })
            return
          }
          let copied = 0
          res.on('data', (c: Buffer) => {
            if (copied + c.length > expectedLen) {
              request.destroy(
                new MaboxError(
                  `Range GET ${reqPath} (${start}-${endInclusive}) overflowed expected ${expectedLen} bytes`,
                ),
              )
              return
            }
            c.copy(target, start + copied)
            copied += c.length
          })
          res.on('end', () => {
            if (copied !== expectedLen) {
              reject(
                new MaboxError(
                  `Range GET ${reqPath} (${start}-${endInclusive}) truncated: got ${copied}/${expectedLen} bytes`,
                ),
              )
              return
            }
            resolve()
          })
          res.on('error', reject)
        },
      )
      request.on('timeout', () => {
        request.destroy(
          new MaboxError(`Timeout after ${timeoutMs}ms on Range GET ${reqPath} (${start}-${endInclusive})`),
        )
      })
      request.on('error', reject)
      request.end()
    })
  }

  /**
   * Zero-HEAD striped raw binary download using RFC 9110 `Range` requests:
   * - Files <= 4 MiB (or legacy servers ignoring `Range`) complete in 1 RTT.
   * - Files > 4 MiB learn `totalSize` from the initial `206 Content-Range`
   *   and fan out up to 4 parallel `Range` streams directly into one `Buffer`.
   */
  edgeDownloadRawFileStriped(reqPath: string, timeoutMs = 300_000): Promise<Buffer> {
    if (!this.edgeBaseUrl || !this.edgeAgent) {
      return Promise.reject(new MaboxError('Edge data plane is not configured'))
    }
    const INITIAL_SLICE_BYTES = 4 * 1024 * 1024
    const MAX_PARALLEL_REMAINDER = 4
    const MIN_SLICE_BYTES = 2 * 1024 * 1024
    const targetBase = this.edgeBaseUrl
    const targetAgent = this.edgeAgent

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        Accept: 'application/octet-stream, */*',
        Range: `bytes=0-${INITIAL_SLICE_BYTES - 1}`,
        Authorization: `Bearer ${this.config.apiKey}`,
      }
      const isHttps = targetBase.protocol === 'https:'
      const mod = isHttps ? https : http
      const request = mod.request(
        {
          hostname: targetBase.hostname,
          port: targetBase.port || (isHttps ? 443 : 80),
          path: this.joinBasePath(targetBase, reqPath),
          method: 'GET',
          headers,
          agent: targetAgent,
          timeout: timeoutMs,
        },
        (res) => {
          const code = res.statusCode ?? 0
          const contentRange = String(res.headers['content-range'] ?? '')

          // RFC 9110: empty (0-byte) files reply 416 with `Content-Range: bytes */0`.
          if (code === 416 && /^bytes\s+\*\/0$/i.test(contentRange.trim())) {
            res.resume()
            res.on('end', () => resolve(Buffer.alloc(0)))
            res.on('error', reject)
            return
          }

          if (code === 206) {
            const m = /^bytes\s+0-(\d+)\/(\d+)$/i.exec(contentRange.trim())
            if (m) {
              const firstEnd = Number(m[1])
              const totalSize = Number(m[2])
              const firstLen = firstEnd + 1
              const fileLimit = this.config.maxFileDownloadBytes
              if (Number.isSafeInteger(totalSize) && totalSize > fileLimit) {
                res.resume()
                request.destroy()
                reject(
                  new MaboxError(
                    `File download exceeded limit of ${fileLimit} bytes (server reported ${totalSize} bytes) on GET ${reqPath}`,
                  ),
                )
                return
              }
              if (
                Number.isSafeInteger(totalSize) &&
                totalSize > 0 &&
                totalSize <= fileLimit &&
                firstLen > 0 &&
                firstLen <= totalSize
              ) {
                const out = Buffer.allocUnsafe(totalSize)
                let firstCopied = 0

                const remainderPromises: Promise<void>[] = []
                if (firstLen < totalSize) {
                  const remaining = totalSize - firstLen
                  const stripeCount = Math.min(
                    MAX_PARALLEL_REMAINDER,
                    Math.max(1, Math.ceil(remaining / MIN_SLICE_BYTES)),
                  )
                  const baseSlice = Math.floor(remaining / stripeCount)
                  let cursor = firstLen
                  for (let i = 0; i < stripeCount; i += 1) {
                    const endInclusive =
                      i === stripeCount - 1 ? totalSize - 1 : cursor + baseSlice - 1
                    remainderPromises.push(
                      this.edgeDownloadRangeInto(reqPath, out, cursor, endInclusive, timeoutMs),
                    )
                    cursor = endInclusive + 1
                  }
                }

                const firstDone = new Promise<void>((resFirst, rejFirst) => {
                  res.on('data', (c: Buffer) => {
                    if (firstCopied + c.length > firstLen) {
                      request.destroy(
                        new MaboxError(`Initial Range GET ${reqPath} overflowed expected ${firstLen} bytes`),
                      )
                      return
                    }
                    c.copy(out, firstCopied)
                    firstCopied += c.length
                  })
                  res.on('end', () => {
                    if (firstCopied !== firstLen) {
                      rejFirst(
                        new MaboxError(
                          `Initial Range GET ${reqPath} truncated: got ${firstCopied}/${firstLen} bytes`,
                        ),
                      )
                      return
                    }
                    resFirst()
                  })
                  res.on('error', rejFirst)
                })

                Promise.all([firstDone, ...remainderPromises])
                  .then(() => resolve(out))
                  .catch(reject)
                return
              }
            }
          }

          const fileLimit = this.config.maxFileDownloadBytes
          const clHeader = res.headers['content-length']
          const expectedLen =
            code >= 200 && code < 300 && typeof clHeader === 'string' && /^\d+$/.test(clHeader)
              ? Number(clHeader)
              : -1
          if (expectedLen > fileLimit) {
            res.resume()
            request.destroy()
            reject(
              new MaboxError(
                `File download exceeded limit of ${fileLimit} bytes (Content-Length ${expectedLen}) on GET ${reqPath}`,
              ),
            )
            return
          }
          let prealloc: Buffer | undefined =
            expectedLen > 0 && expectedLen <= fileLimit
              ? Buffer.allocUnsafe(expectedLen)
              : undefined
          let preallocOffset = 0
          let receivedBytes = 0
          let overflowed = false
          const respChunks: Buffer[] = []
          res.on('data', (c: Buffer) => {
            if (overflowed) return
            receivedBytes += c.length
            if (receivedBytes > fileLimit) {
              overflowed = true
              request.destroy(
                new MaboxError(`File download exceeded limit of ${fileLimit} bytes on GET ${reqPath}`),
              )
              return
            }
            if (prealloc) {
              if (preallocOffset + c.length <= prealloc.length) {
                c.copy(prealloc, preallocOffset)
                preallocOffset += c.length
                return
              }
              if (preallocOffset > 0) {
                respChunks.push(prealloc.subarray(0, preallocOffset))
              }
              prealloc = undefined
            }
            respChunks.push(c)
          })
          res.on('end', () => {
            if (overflowed) return
            const buf =
              prealloc && preallocOffset === prealloc.length
                ? prealloc
                : prealloc && preallocOffset > 0
                  ? prealloc.subarray(0, preallocOffset)
                  : Buffer.concat(respChunks)
            if (code >= 200 && code < 300) {
              resolve(buf)
            } else {
              reject(new MaboxError(`HTTP ${code} GET ${reqPath}: ${buf.toString('utf8').slice(0, 500)}`, code))
            }
          })
          res.on('error', reject)
        },
      )
      request.on('timeout', () => {
        request.destroy(new MaboxError(`Timeout after ${timeoutMs}ms on GET ${reqPath}`))
      })
      request.on('error', reject)
      request.end()
    })
  }

  edgeDownloadBytes(reqPath: string, timeoutMs = 300_000): Promise<Buffer> {
    if (!this.edgeBaseUrl || !this.edgeAgent) {
      return Promise.reject(new MaboxError('Edge data plane is not configured'))
    }
    const targetBase = this.edgeBaseUrl
    const targetAgent = this.edgeAgent

    return new Promise((resolve, reject) => {
      const headers: Record<string, string | number> = {
        Accept: 'application/x-tar, application/octet-stream, */*',
        Authorization: `Bearer ${this.config.apiKey}`,
      }
      const isHttps = targetBase.protocol === 'https:'
      const mod = isHttps ? https : http
      const request = mod.request(
        {
          hostname: targetBase.hostname,
          port: targetBase.port || (isHttps ? 443 : 80),
          path: this.joinBasePath(targetBase, reqPath),
          method: 'GET',
          headers,
          agent: targetAgent,
          timeout: timeoutMs,
        },
        (res) => {
          const code = res.statusCode ?? 0
          const fileLimit = this.config.maxFileDownloadBytes
          const clHeader = res.headers['content-length']
          if (typeof clHeader === 'string' && /^\d+$/.test(clHeader) && Number(clHeader) > fileLimit) {
            res.resume()
            request.destroy()
            reject(
              new MaboxError(
                `Download exceeded limit of ${fileLimit} bytes (Content-Length ${clHeader}) on GET ${reqPath}`,
              ),
            )
            return
          }
          const respChunks: Buffer[] = []
          let receivedBytes = 0
          let overflowed = false
          res.on('data', (c: Buffer) => {
            if (overflowed) return
            receivedBytes += c.length
            if (receivedBytes > fileLimit) {
              overflowed = true
              request.destroy(
                new MaboxError(`Download exceeded limit of ${fileLimit} bytes on GET ${reqPath}`),
              )
              return
            }
            respChunks.push(c)
          })
          res.on('end', () => {
            if (overflowed) return
            const buf = Buffer.concat(respChunks)
            if (code >= 200 && code < 300) {
              resolve(buf)
            } else {
              reject(new MaboxError(`HTTP ${code} GET ${reqPath}: ${buf.toString('utf8').slice(0, 500)}`, code))
            }
          })
          res.on('error', reject)
        },
      )
      request.on('timeout', () => {
        request.destroy(new MaboxError(`Timeout after ${timeoutMs}ms on GET ${reqPath}`))
      })
      request.on('error', reject)
      request.end()
    })
  }

  private requestOn<T>(
    targetBase: URL,
    targetAgent: http.Agent | https.Agent,
    method: string,
    reqPath: string,
    body?: unknown,
    timeoutMs = 180_000,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new Error('Request aborted'))
    }
    return new Promise((resolve, reject) => {
      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined
      const headers: Record<string, string | number> = {
        Accept: 'application/json',
        Authorization: `Bearer ${this.config.apiKey}`,
      }
      if (payload) {
        headers['Content-Type'] = 'application/json'
        headers['Content-Length'] = payload.length
      }
      const isHttps = targetBase.protocol === 'https:'
      const mod = isHttps ? https : http
      const request = mod.request(
        {
          hostname: targetBase.hostname,
          port: targetBase.port || (isHttps ? 443 : 80),
          path: this.joinBasePath(targetBase, reqPath),
          method,
          headers,
          agent: targetAgent,
          timeout: timeoutMs,
        },
        (res) => {
          const limit = this.config.maxJsonResponseBytes
          const clHeader = res.headers['content-length']
          if (typeof clHeader === 'string' && /^\d+$/.test(clHeader) && Number(clHeader) > limit) {
            cleanupAbort()
            res.resume()
            request.destroy()
            reject(
              new MaboxError(
                `Response body exceeded limit of ${limit} bytes (Content-Length ${clHeader}) on ${method} ${reqPath}`,
              ),
            )
            return
          }
          const chunks: Buffer[] = []
          let receivedBytes = 0
          let overflowed = false
          res.on('data', (c: Buffer) => {
            if (overflowed) return
            receivedBytes += c.length
            if (receivedBytes > limit) {
              overflowed = true
              cleanupAbort()
              request.destroy(
                new MaboxError(`Response body exceeded limit of ${limit} bytes on ${method} ${reqPath}`),
              )
              return
            }
            chunks.push(c)
          })
          res.on('end', () => {
            if (overflowed) return
            cleanupAbort()
            const raw = Buffer.concat(chunks).toString('utf8')
            const code = res.statusCode ?? 0
            if (code >= 200 && code < 300) {
              try {
                resolve((raw.trim() ? JSON.parse(raw) : {}) as T)
              } catch {
                reject(new MaboxError(`Invalid JSON from ${method} ${reqPath}: ${raw.slice(0, 200)}`, code))
              }
            } else {
              reject(new MaboxError(`HTTP ${code} ${method} ${reqPath}: ${raw.slice(0, 500)}`, code))
            }
          })
          res.on('error', (err) => {
            cleanupAbort()
            reject(err)
          })
        },
      )

      const onAbort = () => {
        request.destroy(
          signal?.reason instanceof Error ? signal.reason : new Error('Request aborted'),
        )
      }
      const cleanupAbort = () => {
        signal?.removeEventListener('abort', onAbort)
      }
      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true })
      }

      request.on('timeout', () => {
        cleanupAbort()
        request.destroy(new MaboxError(`Timeout after ${timeoutMs}ms on ${method} ${reqPath}`))
      })
      request.on('error', (err) => {
        cleanupAbort()
        reject(err)
      })
      if (payload) request.write(payload)
      request.end()
    })
  }

  /** O(1) sandbox lookup via `POST /v1/command { op: "get" }`. */
  async getSandbox(sbId: string, signal?: AbortSignal): Promise<MaboxSandboxRecord | undefined> {
    try {
      return await this.req<MaboxSandboxRecord>(
        'POST',
        '/v1/command',
        { op: 'get', tenant: this.config.tenant, sandbox: sbId },
        30_000,
        signal,
      )
    } catch (err) {
      if (err instanceof MaboxError && err.statusCode === 404) {
        return undefined
      }
      throw err
    }
  }

  async listSandboxes(): Promise<MaboxSandboxRecord[]> {
    const res = await this.req<{ sandboxes?: MaboxSandboxRecord[] }>(
      'GET',
      `/v1/sandboxes?tenant=${encodeURIComponent(this.config.tenant)}`,
      undefined,
      30_000,
    )
    return Array.isArray(res?.sandboxes) ? res.sandboxes : []
  }

  async waitOperation(opId: string, timeoutMs = 180_000, signal?: AbortSignal): Promise<MaboxOperationResponse> {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const remaining = deadline - Date.now()
      const pollWait = Math.min(10_000, Math.max(500, remaining))
      const st = await this.req<MaboxOperationResponse>(
        'GET',
        `/v1/operation/${encodeURIComponent(opId)}?wait_ms=${pollWait}`,
        undefined,
        pollWait + 10_000,
        signal,
      )
      const phase = st?.operation?.phase
      if (phase === 'Succeeded') return st
      if (phase === 'Failed') {
        throw new MaboxError(`Operation ${opId} failed: ${st?.operation?.error ?? JSON.stringify(st)}`)
      }
    }
    throw new MaboxError(`Timed out waiting for operation ${opId}`)
  }

  async waitObserved(sbId: string, expected: string, timeoutMs = 180_000, signal?: AbortSignal): Promise<MaboxSandboxRecord> {
    const started = Date.now()
    const deadline = started + timeoutMs
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const rec = await this.getSandbox(sbId, signal)
      if (rec) {
        if (rec.observed === expected) return rec
        if (rec.observed === 'Failed' && expected !== 'Failed') {
          throw new MaboxError(`Sandbox ${sbId} entered Failed while waiting for ${expected}: ${JSON.stringify(rec)}`)
        }
      }
      const elapsed = Date.now() - started
      const delayMs = elapsed < 1_000 ? 50 : elapsed < 5_000 ? 150 : 250
      await new Promise((r) => setTimeout(r, delayMs))
    }
    throw new MaboxError(`Timed out waiting for ${sbId} -> ${expected}`)
  }

  async waitCheckpointDurable(sbId: string, ckptId: string, timeoutMs = 180_000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    const qs = `?tenant=${encodeURIComponent(this.config.tenant)}`
    const reqPath = `/v1/sandboxes/${encodeURIComponent(sbId)}/checkpoints/${encodeURIComponent(ckptId)}${qs}`
    while (Date.now() < deadline) {
      try {
        const rec = await this.req<MaboxCheckpointRecord>('GET', reqPath)
        const rs = rec?.remote_state
        if (rs === undefined || rs === null || rs.state === 'durable') {
          return
        }
        if (rs.state === 'failed') {
          throw new MaboxError(`Checkpoint ${ckptId} remote upload failed: ${rs.reason ?? 'unknown'}`)
        }
        if (rs.state === 'local_only') {
          throw new MaboxError(`Checkpoint ${ckptId} is local_only (not durable to remote object store)`)
        }
      } catch (err) {
        if (!(err instanceof MaboxError && err.statusCode === 404)) {
          throw err
        }
      }
      await new Promise((r) => setTimeout(r, 50))
    }
    throw new MaboxError(`Timed out waiting for checkpoint ${ckptId} on ${sbId} to become durable`)
  }
}
