/**
 * Files straight to the server a machine runs on, past the API.
 *
 * The API hands out a short-lived token for one machine
 * (`POST /api/v1/boxes/{id}/direct`) and the address of the machine's server.
 * With it a small file is one request to that server, and a large one goes in
 * parallel parts, compressed when that pays.
 *
 * A command goes the same way when the connection to that server is already
 * open: it is then one short round trip. Each carries a key, so asking again
 * after a broken connection returns the same run instead of starting it twice.
 *
 * This is an optional shortcut. Every method answers `null` when it did not do
 * the job — no direct channel for this machine, the channel broke, the machine
 * sleeps — and the caller then goes through the API as before. Nothing is ever
 * half-done: a written file appears under its name only when all of it arrived.
 */
type Gzip = (data: Uint8Array) => Promise<Uint8Array>

/** Node's gzip, loaded on first use; `null` where there is none — parts then go uncompressed. */
let gzipLoading: Promise<Gzip | null> | undefined
const loadGzip = () =>
  (gzipLoading ??= import('node:zlib').then(
    zlib => {
      // Huffman only: base64 and text shrink by a quarter or more at almost no CPU cost.
      const options = { level: 1, strategy: zlib.constants.Z_HUFFMAN_ONLY }
      return data => new Promise<Uint8Array>((resolve, reject) => zlib.gzip(data, options, (err, out) => (err ? reject(err) : resolve(out))))
    },
    () => null,
  ))

/** Smallest transfer that makes the client ask for a channel (in the background). */
const ASK_FROM_BYTES = 1024 * 1024
/** Smallest transfer that waits for the channel instead of starting without it. */
export const DIRECT_WAIT_FROM_BYTES = 8 * 1024 * 1024
/** Files larger than this go in parallel parts; up to it one request is faster. */
const WHOLE_MAX_BYTES = 1024 * 1024
/** A part is never smaller than this: more requests would cost more than they save. */
const PART_MIN_BYTES = 512 * 1024
/** Block of a compressed part: each is a gzip member of its own, so blocks compress in parallel. */
const GZIP_BLOCK_BYTES = 1024 * 1024
/** Compressed blocks prepared ahead of the network. */
const GZIP_AHEAD = 2
/** Ask for a new token when the current one has less than this left. */
const RENEW_BEFORE_MS = 3 * 60_000
/** Not more often than this, or a client with a wrong clock would ask before every file. */
const RENEW_EVERY_MS = 60_000
/** How long to wait for a token. */
const GRANT_TIMEOUT_MS = 10_000
/** How long the machine's server may take to answer a first hello; without one, files go through the API. */
const HELLO_TIMEOUT_MS = 2_000
/** A request is given up after this long without a single byte moving, however large it is. */
const STALL_TIMEOUT_MS = 30_000
/** Publishing a written file: longer than the server itself allows, so its answer is final. */
const COMMIT_TIMEOUT_MS = 90_000
/** Tidying up nobody waits for: must not keep a finished process alive for long. */
const TIDY_TIMEOUT_MS = 3_000
/** The server answers a longer command with "still running" after this long, and is asked again. */
const RUN_WAIT_S = 50
/** After a broken connection, keep asking for the command's result for this long: the server keeps it for five minutes. */
const RUN_REJOIN_MS = 4 * 60_000
/**
 * Never ask for a command again after this long without word of it, as when the
 * computer slept: the server forgets the key after half an hour, and asking
 * then would start the command once more.
 */
const RUN_FORGET_MS = 10 * 60_000
/** Another client's command has the machine: how often to try again, and for how long at least. */
const RUN_BUSY_EVERY_MS = 500
const RUN_BUSY_WAIT_MS = 60_000
/** Longest pause between two attempts to get a command's result. */
const RUN_PAUSE_MAX_MS = 3_000
/** How often to try again while the server refuses even new tokens. */
const RUN_REFUSED_EVERY_MS = 15_000
/** A server that answered this recently is taken to be reachable for a new machine too. */
const SERVER_FRESH_MS = 5 * 60_000
/** Bodies go out in pieces of this size, so that a slow but moving link is told from a dead one. */
const SEND_CHUNK_BYTES = 256 * 1024
/** After the channel failed on a machine, go through the API for this long. */
const PAUSE_AFTER_FAILURE_MS = 60_000
/** The same for a failure that is the first in a while: often one lost connection, so look again soon. */
const PAUSE_AFTER_FIRST_FAILURE_MS = 5_000
const PART_ATTEMPTS = 3
/** A small file is worth another try only if its connection was lost this soon. */
const ONCE_MORE_WITHIN_MS = 2_000

interface Grant {
  /** `https://<server>/direct/v1` */
  base: string
  token: string
  expiresAt: number
}

interface Channel {
  grant?: Grant
  pending?: Promise<Grant | null>
  /** When a token was last asked for. */
  askedAt?: number
  /** When the server last refused the token. */
  refusedAt?: number
  /** Do not try the channel before this time. */
  offUntil: number
  /** The channel failed here and has not answered since: ask again, but nobody waits for it. */
  shaky?: boolean
  /** The end of the last rest after a failure. */
  restedAt?: number
  /** Sizes of files written or read here: a hint for which way to read them. */
  sizes: Map<string, number>
}

/** What the API answers to `POST /boxes/{id}/direct`, and puts in `direct` of a created machine. */
export interface DirectGrantAnswer {
  url: string
  token: string
  expires_at: string
}

/** A finished command, in the shape of the API's own answer. */
export interface DirectRun {
  status: 'finished'
  run_id?: string
  exit_code?: number
  stdout?: string
  stderr?: string
  stdout_truncated?: boolean
  stderr_truncated?: boolean
  duration_ms?: number
}

/** A machine's server, shared by all machines on it. */
interface Server {
  /** When it last answered a hello. */
  okAt: number
  /** Names this start of the server; without it the server does not take keyed commands. */
  epoch?: string
}

interface Transfer {
  id: string
  size: number
  part_max: number
  parallel: number
}

/** The server's answer about the file itself: the API would say the same, so do not ask it again. */
const FILE_ERRORS = new Set(['FILE_NOT_FOUND', 'IS_A_DIRECTORY', 'NOT_A_REGULAR_FILE', 'PERMISSION_DENIED', 'DISK_FULL'])

/** Codes for "not now": the channel itself is fine. */
const BUSY = new Set(['NOT_RUNNING', 'BOX_BUSY', 'FILES_BUSY', 'RATE_LIMITED', 'FILE_CHANGED'])

/** No byte moved for too long: trying again would wait as long once more. */
class Stalled extends Error {}

/** The command may have started and its result cannot be had: the caller must not run it again. */
export class DirectRunLost extends Error {
  constructor(
    readonly code: string,
    readonly body: Record<string, unknown> = {},
  ) {
    super(`direct channel: ${code}`)
  }
}

/** A request the server refused; `code` is its error code. */
class Refused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly body: Record<string, unknown>,
    /** The token the request came with. */
    readonly grant: Grant,
  ) {
    super(`direct channel: ${status} ${code}`)
  }
}

export class DirectChannel {
  private readonly channels = new Map<string, Channel>()
  private readonly servers = new Map<string, Server>()
  /** Servers new machines of this account run on, as far as this client knows. */
  private readonly bases = new Set<string>()
  private basesAsked = false
  /** Machines being created right now. */
  private creates = 0

  constructor(
    /** Asks the API for a token; `null` means this machine has no direct channel. */
    private readonly requestGrant: (id: string, timeoutMs: number) => Promise<DirectGrantAnswer | null>,
    /** Builds the error the API would have thrown for a {@link FILE_ERRORS} code. */
    private readonly fileError: (method: string, path: string, status: number, body: Record<string, unknown>) => Error,
    /** Asks the API for the servers this account's machines run on; `[]` when it has no direct channel. */
    private readonly requestServers: (timeoutMs: number) => Promise<string[]> = async () => [],
  ) {}

  /**
   * A machine is being created: open a connection to its likely server
   * meanwhile, so that the first command finds it ready. Several machines at
   * once are worth asking the API which servers those are; a single one is not.
   * Nobody waits for any of this. Returns what to call when the create is over.
   */
  creating(): () => void {
    this.creates++
    if (this.bases.size > 0) this.warm(1)
    else if (this.creates > 1 && !this.basesAsked) {
      this.basesAsked = true
      this.requestServers(GRANT_TIMEOUT_MS)
        .then(urls => {
          if (!Array.isArray(urls)) return
          for (const url of urls.slice(0, 2)) if (typeof url === 'string' && /^https:\/\/[^/?#]+$/.test(url)) this.bases.add(`${url}/direct/v1`)
          this.warm(this.creates)
        })
        .catch(() => {})
    }
    return () => void this.creates--
  }

  /** Open `n` connections to each likely server. */
  private warm(n: number): void {
    for (const base of this.bases) for (let i = 0; i < n; i++) this.greet(base)
  }

  /** Say hello to a server; nobody waits for the answer. */
  private greet(base: string): void {
    this.hello({ base, token: '', expiresAt: 0 }).catch(() => {})
  }

  /** The API sent a token along with the created machine. */
  adopt(id: string, answer: DirectGrantAnswer): void {
    const grant = toGrant(answer)
    if (!grant) return
    const ch: Channel = { offUntil: 0, sizes: new Map(), askedAt: Date.now() }
    this.channels.set(id, ch)
    if (this.bases.size < 2) this.bases.add(grant.base)
    if (Date.now() - (this.servers.get(grant.base)?.okAt ?? -Infinity) < SERVER_FRESH_MS) {
      ch.grant = grant
      return
    }
    ch.pending = this.hello(grant)
      .then(
        () => (ch.grant = grant),
        () => {
          this.pause(ch)
          return null
        },
      )
      .finally(() => (ch.pending = undefined))
  }

  /**
   * Run a command. `null` — it did not start, use the API. Throws
   * {@link DirectRunLost} when it may have started but its result is lost.
   */
  async run(id: string, payload: { cmd: string; env?: Record<string, string>; timeout_s: number }): Promise<DirectRun | null> {
    const first = await this.grantFor(id, 0)
    if (!first) return null
    const epoch = this.servers.get(first.base)?.epoch
    if (!epoch) {
      if (!this.servers.has(first.base)) this.greet(first.base)
      return null
    }
    const json = { ...payload, run_key: crypto.randomUUID(), epoch, wait_s: RUN_WAIT_S }
    const longestMs = (payload.timeout_s + 60) * 1000
    const busyUntil = Date.now() + Math.max(RUN_BUSY_WAIT_MS, payload.timeout_s * 1000)
    let deadline = Date.now() + longestMs
    let sent = false // an earlier request may have started the command
    let running = false // the server said so
    let heardAt = 0 // when the last request that got word of the command was sent, or the first one
    let brokenAt: number | undefined
    let refusedToken = false
    let pause = 100
    const wait = async (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    // Once a request may have started the command, no later answer makes it safe to run again.
    const lost = (code: string, body: Record<string, unknown> = {}) => {
      const started = running || body.command_started === true
      return new DirectRunLost(code, { ...body, ...(sent || started ? { command_started: started || undefined } : {}), retry_safe: false })
    }
    for (;;) {
      // The time of asking, not of the answer: the computer may sleep before it reads one.
      const askedAt = Date.now()
      if (!sent) heardAt = askedAt
      else if (askedAt - heardAt > RUN_FORGET_MS) throw lost('EXEC_CONNECTION_LOST')
      const grant = this.current(id, first)
      let err: unknown
      try {
        const body = await this.send(grant, 'POST', '/runs', { json, timeoutMs: (RUN_WAIT_S + 15) * 1000 }, async res => (await res.json()) as DirectRun | { status: 'running' })
        if (body.status === 'finished') return body
        if (body.status !== 'running') throw new Error('direct channel: bad answer')
        // The command's own time counts from here, not from when it queued for the machine.
        if (!running) deadline = Date.now() + longestMs
        sent = running = true
        heardAt = askedAt
        brokenAt = undefined
        refusedToken = false
        pause = 100
        if (Date.now() > deadline) throw lost('EXEC_TIMEOUT')
        continue
      } catch (e) {
        if (e instanceof DirectRunLost) throw e
        err = e
      }

      if (err instanceof Refused && err.status === 401) {
        // The token ran out: get the next one, as often as a long command needs it.
        const next = await this.replace(id, grant)
        if (next && !refusedToken) {
          refusedToken = true
          continue
        }
        if (!sent) {
          const ch = this.channels.get(id)
          if (ch) this.pause(ch)
          return null
        }
      } else if (err instanceof Refused && (err.code === 'BOX_BUSY' || (sent && err.status === 429))) {
        // Another command has the machine and this one has not started: queue for it here.
        if (Date.now() > busyUntil) {
          if (sent) throw lost(err.code || 'RATE_LIMITED', err.body)
          throw new DirectRunLost(err.code, err.body)
        }
        await wait(RUN_BUSY_EVERY_MS)
        continue
      } else if (err instanceof Refused && err.code) {
        // The agent's own answer, so it is final.
        if (err.code === 'AGENT_RESTARTED' && this.servers.get(grant.base)?.epoch === epoch) {
          // Learn the name of its new start for the next command.
          this.servers.delete(grant.base)
          this.greet(grant.base)
        }
        // Its text is no evidence: it quotes what the command itself printed.
        const never = err.code === 'AGENT_RESTARTED' || err.status === 403 || (err.body.retry_safe === true && err.body.command_started === false)
        if (sent || !never) throw lost(err.code, err.body)
        const ch = this.channels.get(id)
        if (err.status === 403 && ch) this.pause(ch)
        else if (err.code !== 'AGENT_RESTARTED' && ![400, 413].includes(err.status)) this.failed(id, err)
        return null
      } else if (err instanceof Refused && [404, 405, 413].includes(err.status)) {
        // No such address: a server that does not take keyed commands (any more). Files may still work.
        if (err.status !== 413) this.servers.set(grant.base, { okAt: Date.now() })
        if (sent) throw lost('EXEC_CONNECTION_LOST')
        return null
      } else if (!sent && ((err instanceof Refused && [429, 503].includes(err.status)) || neverConnected(err))) {
        // Turned away by the web server in front of the agent, or never got there.
        this.failed(id, err)
        return null
      }

      // It may have started: ask for the same run again.
      sent = true
      if (brokenAt === undefined) {
        brokenAt = Date.now()
        this.greet(grant.base) // no answer: other machines stop counting on that server
      }
      if (Date.now() - brokenAt > RUN_REJOIN_MS || Date.now() > deadline) {
        this.failed(id, err)
        throw lost('EXEC_CONNECTION_LOST')
      }
      // Every try with a refused token asks the API for another one: not that often.
      await wait(err instanceof Refused && err.status === 401 ? RUN_REFUSED_EVERY_MS : pause)
      pause = Math.min(pause * 2, RUN_PAUSE_MAX_MS)
    }
  }

  /** Write a whole file. `true` — written; `null` — not done, use the API. */
  async write(id: string, path: string, data: Uint8Array): Promise<true | null> {
    const grant = await this.grantFor(id, data.length)
    if (!grant) return null
    const done = await this.attempt(id, 'PUT', path, async () => {
      if (data.length <= WHOLE_MAX_BYTES) {
        await this.onceMore(() => this.send(grant, 'PUT', `/files?path=${encodeURIComponent(path)}`, { body: data }, wrote(data.length)))
        return true as const
      }
      const t = await this.open(grant, { op: 'write', path, size: data.length })
      try {
        const gzip = await gzipIfWorth(data)
        await eachPart(t, (offset, length, stop) => {
          const part = data.subarray(offset, offset + length)
          return this.repeat(id, grant, stop, g =>
            this.send(
              g,
              'PUT',
              `/files/t/${t.id}/${offset}`,
              {
                stop,
                stream: gzip ? gzipBlocks(part, gzip) : [part],
                headers: { 'X-Uno-Part-Size': String(length), ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) },
              },
              wrote(length),
            ),
          )
        })
        await this.repeat(id, grant, undefined, g => this.send(g, 'POST', `/files/t/${t.id}/commit`, { timeoutMs: COMMIT_TIMEOUT_MS }, wrote(data.length)))
      } catch (err) {
        this.tidy(id, grant, 'DELETE', `/files/t/${t.id}`)
        throw err
      }
      return true as const
    })
    if (done) this.remember(id, path, data.length)
    return done
  }

  /**
   * Read a whole file; `null` — not done, use the API. `size` is the file's
   * size if the caller already knows it.
   */
  async read(id: string, path: string, size?: number): Promise<Buffer | null> {
    const known = size ?? this.channels.get(id)?.sizes.get(path)
    const grant = await this.grantFor(id, known ?? 0)
    if (!grant) return null
    const bytes = await this.attempt(id, 'GET', path, async () => {
      if (known === undefined || known <= WHOLE_MAX_BYTES) {
        try {
          return await this.onceMore(() =>
            this.send(grant, 'GET', `/files?path=${encodeURIComponent(path)}&max_bytes=${WHOLE_MAX_BYTES}`, {}, async res => Buffer.from(await res.arrayBuffer())),
          )
        } catch (err) {
          if (!(err instanceof Refused) || err.code !== 'FILE_TOO_LARGE') throw err
        }
      }
      const t = await this.open(grant, { op: 'read', path })
      const out = Buffer.allocUnsafe(t.size)
      try {
        await eachPart(t, (offset, length, stop) =>
          this.repeat(id, grant, stop, g =>
            this.send(g, 'GET', `/files/t/${t.id}/${offset}/${length}`, { stop, headers: { 'X-Uno-Compress': '1' } }, (res, moved) =>
              readInto(res, out.subarray(offset, offset + length), moved),
            ),
          ),
        )
      } catch (err) {
        this.tidy(id, grant, 'DELETE', `/files/t/${t.id}`)
        throw err
      }
      this.tidy(id, grant, 'POST', `/files/t/${t.id}/commit`)
      return out
    })
    if (bytes) this.remember(id, path, bytes.length)
    return bytes
  }

  /** Delete a file or directory. `true` — deleted; `null` — not done, use the API. */
  async remove(id: string, path: string, command: string): Promise<true | null> {
    const grant = await this.grantFor(id, 0)
    if (!grant) return null
    try {
      const run = await this.send(grant, 'POST', '/run', { json: { cmd: command, timeout_s: 60 }, timeoutMs: 90_000 }, async res => (await res.json()) as { exit_code?: number })
      // Any other exit code: let the API's run repeat it and report why (deleting twice is harmless).
      if (run.exit_code !== 0) return null
      this.channels.get(id)?.sizes.delete(path)
      return true
    } catch (err) {
      this.failed(id, err)
      return null
    }
  }

  /** Whether there is a channel for a transfer of this size right now; asks for one if it is worth it. */
  async ready(id: string, bytes: number): Promise<boolean> {
    return (await this.grantFor(id, bytes)) !== null
  }

  /** Whether a channel is open already. Answers at once and asks for nothing. */
  isOpen(id: string): boolean {
    const ch = this.channels.get(id)
    const now = Date.now()
    return ch?.grant !== undefined && ch.grant.expiresAt - now > 60_000 && now >= ch.offUntil
  }

  /** The machine is gone: forget it. */
  forget(id: string): void {
    this.channels.delete(id)
  }

  /** The channel's token, or `null` to go through the API this time. */
  private async grantFor(id: string, bytes: number): Promise<Grant | null> {
    let ch = this.channels.get(id)
    if (!ch) {
      if (bytes < ASK_FROM_BYTES) return null
      ch = { offUntil: 0, sizes: new Map() }
      this.channels.set(id, ch)
    }
    const now = Date.now()
    if (now < ch.offUntil) return null
    const left = ch.grant ? ch.grant.expiresAt - now : 0
    if (left < RENEW_BEFORE_MS && (ch.grant || ch.pending || ch.shaky || bytes >= ASK_FROM_BYTES)) this.askAgain(id, ch)
    // A longer transfer takes the next token on the way, see `current`.
    if (ch.grant && left > 60_000) return ch.grant
    return ch.pending && !ch.shaky && bytes >= DIRECT_WAIT_FROM_BYTES ? ch.pending : null
  }

  /** The newest token for a transfer that started with `grant`; asks for the next one in time. */
  private current(id: string, grant: Grant): Grant {
    const ch = this.channels.get(id)
    if (!ch) return grant
    const newest = ch.grant ?? grant
    if (newest.expiresAt - Date.now() < RENEW_BEFORE_MS && Date.now() >= ch.offUntil) this.askAgain(id, ch)
    return newest
  }

  private askAgain(id: string, ch: Channel): void {
    if (ch.grant && Date.now() - (ch.askedAt ?? 0) < RENEW_EVERY_MS) return
    ch.pending ??= this.renew(id, ch)
  }

  /** Tell the server a transfer is over now, not in two minutes. Nobody waits for the answer. */
  private tidy(id: string, grant: Grant, method: string, path: string): void {
    void this.send(this.current(id, grant), method, path, { timeoutMs: TIDY_TIMEOUT_MS }, discard).catch(() => {})
  }

  /** A whole file in one request: a connection lost on the way is worth one more try, any answer is not. */
  private async onceMore<T>(fn: () => Promise<T>): Promise<T> {
    const began = Date.now()
    try {
      return await fn()
    } catch (err) {
      // `fetch` reports a lost connection as a TypeError, before the answer and in the middle of it.
      if (!(err instanceof TypeError) || neverConnected(err) || Date.now() - began > ONCE_MORE_WITHIN_MS) throw err
      return fn()
    }
  }

  /**
   * Send one part, again if it broke: parts go by offset, so repeating one is
   * harmless. A token that ran out on the way is replaced once.
   */
  private async repeat<T>(id: string, grant: Grant, stop: AbortSignal | undefined, fn: (grant: Grant) => Promise<T>): Promise<T> {
    let renewed = false
    for (let attempt = 1; ; attempt++) {
      const g = this.current(id, grant)
      try {
        return await fn(g)
      } catch (err) {
        if (err instanceof Refused && err.status === 401 && !renewed && !stop?.aborted) {
          renewed = true
          if (await this.replace(id, g)) continue
        }
        const again = err instanceof Refused ? [429, 502, 503].includes(err.status) : !(err instanceof Stalled)
        if (!again || attempt >= PART_ATTEMPTS || stop?.aborted) throw err
        await new Promise(resolve => setTimeout(resolve, 200 * attempt))
      }
    }
  }

  /** The server refused this token: the next one, which another request may have brought already. */
  private async replace(id: string, refused: Grant): Promise<Grant | null> {
    const ch = this.channels.get(id)
    if (!ch) return null
    if (ch.grant === refused) {
      ch.grant = undefined
      ch.refusedAt = Date.now()
    }
    if (ch.grant) return ch.grant
    // The API has just failed to give one: do not press it.
    if (!ch.pending && Date.now() < ch.offUntil) {
      ch.shaky = true // ask again later, whatever comes next
      return null
    }
    return (ch.pending ??= this.renew(id, ch))
  }

  /** Leave the channel alone for a while, then start over with a hello. */
  private pause(ch: Channel): void {
    ch.grant = undefined
    ch.shaky = true
    const now = Date.now()
    if (now < ch.offUntil) return // several requests may bring the same bad news
    ch.offUntil = now + (now - (ch.restedAt ?? -Infinity) < PAUSE_AFTER_FAILURE_MS ? PAUSE_AFTER_FAILURE_MS : PAUSE_AFTER_FIRST_FAILURE_MS)
    ch.restedAt = ch.offUntil
  }

  private async renew(id: string, ch: Channel): Promise<Grant | null> {
    ch.askedAt = Date.now()
    try {
      const g = await this.requestGrant(id, GRANT_TIMEOUT_MS)
      const grant = g && toGrant(g)
      if (!grant) {
        ch.offUntil = Infinity
        return null
      }
      if (!ch.grant || ch.grant.expiresAt <= Date.now()) await this.hello(grant)
      ch.shaky = false
      ch.grant = grant
      return ch.grant
    } catch {
      if (!ch.grant || ch.grant.expiresAt <= Date.now()) ch.shaky = true
      ch.offUntil = Date.now() + PAUSE_AFTER_FAILURE_MS
      return null
    } finally {
      ch.pending = undefined
    }
  }

  /**
   * Make sure the machine's server can be reached from here before a file
   * depends on it: a firewall that swallows packets would cost the file many
   * seconds. The connection it opens is then used for the file.
   */
  private async hello(grant: Grant): Promise<void> {
    const began = Date.now()
    try {
      const epoch = await this.send(grant, 'GET', '/health', { timeoutMs: HELLO_TIMEOUT_MS }, async res => (JSON.parse(await res.text()) as { epoch?: string }).epoch)
      this.servers.set(grant.base, { okAt: Date.now(), epoch })
    } catch (err) {
      if (!(err instanceof Refused) || err.status >= 500) {
        // One of many at once may fail; an answer since then counts for more.
        if ((this.servers.get(grant.base)?.okAt ?? 0) < began) this.servers.delete(grant.base)
        throw err
      }
      this.servers.set(grant.base, { okAt: Date.now() })
    }
  }

  private remember(id: string, path: string, size: number): void {
    const sizes = this.channels.get(id)?.sizes
    if (!sizes) return
    if (sizes.size >= 1000) sizes.clear()
    sizes.set(path, size)
  }

  private async attempt<T>(id: string, method: string, path: string, fn: () => Promise<T>): Promise<T | null> {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof Refused && FILE_ERRORS.has(err.code)) throw this.fileError(method, path, err.status, err.body)
      this.failed(id, err)
      return null
    }
  }

  /** Decide how long to leave the channel alone after a failure. */
  private failed(id: string, err: unknown): void {
    const ch = this.channels.get(id)
    if (!ch) return
    if (err instanceof Refused) {
      // Asleep or busy: the API wakes it or queues; the channel itself is fine.
      if (BUSY.has(err.code)) return
      // Token refused: ask for a new one. Refused again soon after: the server does not take our tokens, leave it alone.
      if (err.status === 401 || err.status === 403) {
        // Several requests may bring the same bad news: only the first one counts.
        if (ch.grant !== err.grant) return
        const again = Date.now() - (ch.refusedAt ?? -Infinity) < RENEW_EVERY_MS
        ch.refusedAt = Date.now()
        if (again) return this.pause(ch)
        ch.grant = undefined
        this.askAgain(id, ch)
        return
      }
      // A server without the file routes answers like any unknown address.
      if (err.status === 404 && !err.code) {
        ch.offUntil = Infinity
        return
      }
    }
    // The server itself failed, not this machine: the others must not count on it either before it answers again.
    if (ch.grant && !(err instanceof Refused && err.code)) this.servers.delete(ch.grant.base)
    this.pause(ch)
  }

  private async open(grant: Grant, req: { op: 'read' | 'write'; path: string; size?: number }): Promise<Transfer> {
    const t = await this.send(grant, 'POST', '/files/open', { json: req }, async res => (await res.json()) as Transfer)
    if (typeof t.id !== 'string' || !(t.size >= 0) || !(t.part_max > 0) || !(t.parallel > 0)) throw new Error('direct channel: bad answer')
    if (req.op === 'write' && t.size !== req.size) throw new Error(`direct channel: opened for ${t.size} of ${req.size} bytes`)
    return t
  }

  /** One request; `use` reads the answer and calls `moved` whenever a piece of it arrives. */
  private async send<T>(
    grant: Grant,
    method: string,
    path: string,
    opts: {
      body?: Uint8Array
      /** A body sent piece by piece, without announcing its length. */
      stream?: Iterable<Uint8Array> | AsyncIterable<Uint8Array>
      json?: unknown
      headers?: Record<string, string>
      timeoutMs?: number
      /** Aborts the request from outside. */
      stop?: AbortSignal
    },
    use: (res: Response, moved: () => void) => Promise<T>,
  ): Promise<T> {
    const ctl = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    let over = false // the body may still ask for a piece after the answer
    const moved = () => {
      clearTimeout(timer)
      if (!over && !ctl.signal.aborted) timer = setTimeout(() => ctl.abort(new Stalled(`direct channel: ${method} stalled`)), opts.timeoutMs ?? STALL_TIMEOUT_MS)
    }
    const body = opts.json !== undefined ? JSON.stringify(opts.json) : opts.stream ? pieces(opts.stream, moved) : opts.body
    const stopped = () => ctl.abort(opts.stop?.reason)
    if (opts.stop?.aborted) stopped()
    opts.stop?.addEventListener('abort', stopped)
    moved()
    try {
      const res = await fetch(grant.base + path, {
        method,
        headers: {
          ...(grant.token ? { Authorization: `Bearer ${grant.token}` } : {}),
          ...(body !== undefined ? { 'Content-Type': opts.json !== undefined ? 'application/json' : 'application/octet-stream' } : {}),
          ...opts.headers,
        },
        body: body as BodyInit | undefined,
        signal: ctl.signal,
        redirect: 'manual',
        ...(opts.stream ? { duplex: 'half' } : {}),
      } as RequestInit)
      moved()
      if (res.status === 200 || res.status === 202) return await use(res, moved)
      const text = await res.text() // cut short: a broken connection, not a refusal
      let parsed: Record<string, unknown> = {}
      try {
        parsed = (JSON.parse(text) ?? {}) as Record<string, unknown>
      } catch {
        // Not our server's answer: no code.
      }
      throw new Refused(res.status, typeof parsed.error === 'string' ? parsed.error : '', parsed, grant)
    } catch (err) {
      // `fetch` may wrap the reason of the abort.
      throw ctl.signal.aborted ? ctl.signal.reason : err
    } finally {
      over = true
      clearTimeout(timer)
      opts.stop?.removeEventListener('abort', stopped)
    }
  }
}

function toGrant(answer: DirectGrantAnswer): Grant | null {
  const m = /^(https:\/\/[^/?#]+\/direct\/v1)\/run$/.exec(answer.url)
  return m && answer.token ? { base: m[1], token: answer.token, expiresAt: Date.parse(answer.expires_at) || 0 } : null
}

/** The connection was never made, so nothing was sent. The same codes may also end an open one: only the failed call tells. */
function neverConnected(err: unknown): boolean {
  const cause = (err as { cause?: { code?: unknown; syscall?: unknown; errors?: unknown } } | undefined)?.cause
  if (!cause) return false
  if (cause.code === 'UND_ERR_CONNECT_TIMEOUT') return true
  // One error per address tried, when the name has several.
  const all: unknown[] = Array.isArray(cause.errors) && cause.errors.length > 0 ? cause.errors : [cause]
  return all.every(e => ['connect', 'getaddrinfo'].includes(String((e as { syscall?: unknown } | undefined)?.syscall)))
}

/** The server says how much it stored: anything else than what was sent is a failed write. */
function wrote(bytes: number): (res: Response) => Promise<void> {
  return async res => {
    const { size } = (await res.json()) as { size?: number }
    if (size !== bytes) throw new Error(`direct channel: wrote ${size} of ${bytes} bytes`)
  }
}

/** Read an answer nobody needs, so that its connection can be used again. */
async function discard(res: Response): Promise<void> {
  await res.arrayBuffer()
}

/**
 * Run `fn` over the file's parts, `parallel` at a time — normally one part per
 * connection. The first part to fail stops the rest: the API takes over at once.
 */
async function eachPart(t: Transfer, fn: (offset: number, length: number, stop: AbortSignal) => Promise<void>): Promise<void> {
  const step = Math.min(t.part_max, Math.max(PART_MIN_BYTES, Math.ceil(t.size / t.parallel)))
  const stop = new AbortController()
  let next = 0
  let failure: { err: unknown } | undefined
  const worker = async () => {
    while (!failure && next < t.size) {
      const offset = next
      next += step
      try {
        await fn(offset, Math.min(step, t.size - offset), stop.signal)
      } catch (err) {
        failure ??= { err }
        stop.abort(err)
      }
    }
  }
  await Promise.all(Array.from({ length: t.parallel }, worker))
  if (failure) throw (failure as { err: unknown }).err
}

/** Copy a response into `out`, which it must fill exactly. */
async function readInto(res: Response, out: Buffer, moved: () => void): Promise<void> {
  let at = 0
  if (res.body) {
    const reader = res.body.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      moved()
      if (at + value.length > out.length) {
        await reader.cancel().catch(() => {})
        throw new Error('direct channel: part is longer than asked')
      }
      out.set(value, at)
      at += value.length
    }
  }
  if (at !== out.length) throw new Error(`direct channel: got ${at} of ${out.length} bytes`)
}

/** `source` as a stream of small pieces; `moved` is called each time the network takes one. */
function pieces(source: Iterable<Uint8Array> | AsyncIterable<Uint8Array>, moved: () => void): ReadableStream<Uint8Array> {
  const cut = (async function* () {
    for await (const block of source) {
      for (let at = 0; at < block.length; at += SEND_CHUNK_BYTES) yield block.subarray(at, at + SEND_CHUNK_BYTES)
    }
  })()
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await cut.next()
      if (done) return controller.close()
      moved()
      controller.enqueue(value)
    },
    async cancel() {
      await cut.return(undefined)
    },
  })
}

/** The compressor, if there is one and it pays for `data`, judged by a sample from the middle. */
async function gzipIfWorth(data: Uint8Array): Promise<Gzip | null> {
  const gzip = await loadGzip()
  if (!gzip) return null
  const from = Math.floor(data.length / 2)
  const sample = data.subarray(from, from + 64 * 1024)
  return (await gzip(sample)).length < sample.length * 0.9 ? gzip : null
}

/** `data` as gzip members, one per block, the next ones compressing while one is being sent. */
async function* gzipBlocks(data: Uint8Array, gzip: Gzip): AsyncGenerator<Uint8Array> {
  const queue: Promise<Uint8Array>[] = []
  for (let at = 0; at < data.length || queue.length > 0; ) {
    while (at < data.length && queue.length < GZIP_AHEAD) {
      const block = gzip(data.subarray(at, at + GZIP_BLOCK_BYTES))
      block.catch(() => {}) // reported when its turn comes
      queue.push(block)
      at += GZIP_BLOCK_BYTES
    }
    yield await queue.shift()!
  }
}
