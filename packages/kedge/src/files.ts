import { escapeShellArg } from '@computesdk/provider'
import { canUseHttp2, checkAccess, pooledRequest, type ResolvedConfig } from './client'

const MIB = 1024 * 1024

function* textChunks(text: string, chars: number) {
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + chars, text.length)
    // Keep UTF-16 surrogate pairs together when encoding each chunk.
    const last = text.charCodeAt(end - 1)
    if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--
    yield text.slice(start, end)
    start = end
  }
}

// Keep Node versions without native zstd on the raw PUT path.
type UploadCodec = {
  zstdCompressSync?: (data: Uint8Array, options: { params: Record<number, number> }) => Buffer
  createZstdCompress?: (options: { params: Record<number, number>; chunkSize: number }) => import('node:stream').Transform
  constants: Record<string, number>
}

function zstdParams(constants: Record<string, number>) {
  return {
    [constants.ZSTD_c_compressionLevel]: 1,
    [constants.ZSTD_c_checksumFlag]: 1,
  }
}

function zstdUpload() {
  if (typeof process === 'undefined') return
  const zlib = process.getBuiltinModule?.('node:zlib') as UploadCodec | undefined
  const stream = process.getBuiltinModule?.('node:stream')
  if (!zlib?.createZstdCompress || !stream) return
  const { createZstdCompress, constants } = zlib
  return () => stream.Duplex.toWeb(createZstdCompress({
    chunkSize: 256 * 1024,
    params: zstdParams(constants),
  })) as ReadableWritablePair<Uint8Array, Uint8Array>
}

function fileUpload(text: string, compress: ReturnType<typeof zstdUpload>) {
  if (!compress && text.length < MIB) return { body: text }
  const chunks = textChunks(text, 256 * 1024)
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks.next()
      if (chunk.done) controller.close()
      else controller.enqueue(Buffer.from(chunk.value))
    },
  })
  return { body: compress ? body.pipeThrough(compress()) : body, duplex: 'half' as const }
}

function failedToConnect(cause: unknown): boolean {
  const error = cause as (NodeJS.ErrnoException & { errors?: unknown[] }) | undefined
  if (Array.isArray(error?.errors)) return error.errors.length > 0 && error.errors.every(failedToConnect)
  return error?.syscall === 'connect' || error?.code === 'EAI_AGAIN' || error?.code === 'UND_ERR_CONNECT_TIMEOUT'
}

// Older Node fetch versions return encoded bytes unchanged when sent zstd.
function fetchDecodesZstd(): boolean {
  const versions = typeof process !== 'undefined' && process.versions
  if (!versions || !versions.undici || Number.parseInt(versions.node, 10) < 24) return false
  const [major, minor] = versions.undici.split('.').map(Number)
  return major > 7 || (major === 7 && minor >= 16)
}

type FileMethod = 'GET' | 'PUT' | 'DELETE'

async function writeSmallFile(config: ResolvedConfig, endpoint: string, text: string) {
  const bytes = Buffer.from(text)
  if (bytes.length < 32 * 1024) return pooledRequest(config, 'PUT', endpoint, bytes)
  const zlib = process.getBuiltinModule?.('node:zlib') as UploadCodec | undefined
  if (zlib?.zstdCompressSync) {
    const compressed = zlib.zstdCompressSync(bytes, { params: zstdParams(zlib.constants) })
    // Only pay the decoding cost if compression saves at least one eighth.
    if (compressed.length * 8 <= bytes.length * 7) {
      const res = await pooledRequest(config, 'POST', `${endpoint}&size=${bytes.length}`, compressed)
      if (res?.status !== 405) return res
    }
  }
  return pooledRequest(config, 'PUT', endpoint, bytes)
}

/** A null result means this host needs the shell fallback. */
export async function fileRequest(config: ResolvedConfig, id: string, path: string, method: FileMethod, content?: string) {
  const endpoint = `/sandboxes/${encodeURIComponent(id)}/files?path=${encodeURIComponent(path)}`
  const size = content === undefined ? 0 : Buffer.byteLength(content)
  // Keep large transfers off the HTTP/2 workers to avoid copying whole files between threads.
  let res
  if (canUseHttp2(config)) {
    if (method === 'DELETE') res = await pooledRequest(config, method, endpoint)
    else if (content !== undefined && size < MIB) res = await writeSmallFile(config, endpoint, content)
  }
  if (!res) {
    const response = await fetchFile(config, endpoint, method, size, content)
    res = { status: response.status, ok: response.ok, text: await response.text() }
  }
  if (res.ok || (method === 'DELETE' && res.status === 404)) return res.text
  if (res.status === 405 || res.status === 501) return null
  checkAccess(res.status, res.text)
  const action = { GET: 'read', PUT: 'write', DELETE: 'remove' }[method]
  throw new Error(`Failed to ${action} ${path} (${res.status}): ${res.text}`)
}

async function fetchFile(config: ResolvedConfig, endpoint: string, method: FileMethod, size: number, content?: string) {
  const url = config.baseUrl + endpoint
  const headers: Record<string, string> = { Authorization: config.authHeader }
  if (method === 'GET' && fetchDecodesZstd()) headers['Accept-Encoding'] = 'zstd'
  const codec = size >= MIB && size <= 256 * MIB ? zstdUpload() : undefined
  // Rebuild the stream only after a failed dial or an explicit refusal
  // of the compressed method. Legacy PUT writes its body verbatim.
  const send = (compress: typeof codec) => {
    if (content === undefined) return fetch(url, { method, headers })
    const upload = fileUpload(content, compress)
    const fileHeaders = { ...headers, 'Content-Type': 'application/octet-stream' }
    // Fetch computes the UTF-8 length for strings. An explicit second
    // length can be rejected by the active Undici dispatcher.
    if (typeof upload.body === 'string') return fetch(url, { method, headers: fileHeaders, ...upload })
    return compress
      ? fetch(`${url}&size=${size}`, { method: 'POST', headers: { ...fileHeaders, 'Content-Encoding': 'zstd' }, ...upload })
      : fetch(url, { method, headers: { ...fileHeaders, 'Content-Length': String(size) }, ...upload })
  }
  const response = await send(codec).catch(error => {
    if (failedToConnect(error?.cause)) return send(codec)
    throw error
  })
  if (codec && response.status === 405) {
    await response.body?.cancel()
    return send(undefined)
  }
  return response
}

// Each UTF-16 unit takes at most three UTF-8 bytes, even after shell escaping.
// Leave space for the path and command under Linux's 128 KiB argument limit.
const SHELL_CHUNK_CHARS = 32 * 1024

export async function writeWithShell(path: string, content: string, exec: (cmd: string) => Promise<string>) {
  const file = `"${escapeShellArg(path)}"`
  const mkdir = `dir=$(dirname -- ${file}) && mkdir -p -- "$dir"`
  if (content.length <= SHELL_CHUNK_CHARS) {
    await exec(`${mkdir} && printf '%s' "${escapeShellArg(content)}" > ${file}`)
    return
  }

  // Stage chunks on the same filesystem so a failed append leaves the destination intact.
  const tmp = await exec(`${mkdir} && mktemp -- "$dir/.computesdk.XXXXXX"`)
  const staged = `"${escapeShellArg(tmp.replace(/\n$/, ''))}"`
  try {
    for (const chunk of textChunks(content, SHELL_CHUNK_CHARS)) {
      await exec(`printf '%s' "${escapeShellArg(chunk)}" >> ${staged}`)
    }
    await exec(`mv -fT -- ${staged} ${file}`)
  } catch (error) {
    await exec(`rm -f -- ${staged}`).catch(() => {})
    throw error
  }
}
