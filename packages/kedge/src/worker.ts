import type { MessagePort, Worker } from 'node:worker_threads'
import { preconnect, requestHttp2, type RawHttpResponse } from './http2'

type Reply = RawHttpResponse | null
type Send = (path: string, method: string, auth: string, body?: string | Uint8Array, direct?: string) => Promise<Reply>
type WireRequest = [id: number, ...request: Parameters<Send>]
type WireReply = [id: number, reply: Reply, error?: Error]

interface WorkerInit {
  kedgePool: true
  origin: string
  healthPath: string
  /** One flag per worker, set once it is connected. */
  ready: Int32Array
  index: number
}

interface Slot {
  worker: Worker
  pending: Map<number, { resolve(reply: Reply): void; reject(error: Error): void }>
  send: Send
}

const IDLE_MS = 30_000
const WARMUP_REQUESTS = 48
const BATCH = 8

/**
 * Groups items made together, because a message between threads costs about as much as
 * a request. Full groups go at once so the other thread can start on them.
 */
function batch<T>(post: (items: T[]) => void, later: (flush: () => void) => void): (item: T) => void {
  let items: T[] = []
  const flush = () => {
    if (!items.length) return
    post(items)
    items = []
  }
  return item => {
    items.push(item)
    if (items.length === BATCH) flush()
    else if (items.length === 1) later(flush)
  }
}

const pools = new Map<string, () => Send | undefined>()
// A bundled app may lack the worker file or import.meta.url. This thread then sends everything.
let broken = false

/** Starts worker threads for an origin. The result picks the least busy one, or nothing until one has connected. */
export function getPool(origin: string, size: number, healthPath: string): (() => Send | undefined) | undefined {
  const key = `${origin}/${size}`
  const existing = pools.get(key)
  if (existing) return existing
  const threads = process.getBuiltinModule?.('node:worker_threads')
  if (broken || !threads?.isMainThread) return

  // Shared memory, because this thread is too busy during a burst to read a message.
  const ready = new Int32Array(new SharedArrayBuffer(size * 4))
  const slots: Slot[] = []

  for (let index = 0; index < size; index++) {
    const workerData: WorkerInit = { kedgePool: true, origin, healthPath, ready, index }
    let worker: Worker
    try {
      // Not worker.js, which a bundled app may have of its own.
      worker = new threads.Worker(new URL('./kedge-worker.js', import.meta.url), { workerData, execArgv: [] })
    } catch {
      broken = true
      for (const slot of slots) void slot.worker.terminate()
      return
    }

    const pending: Slot['pending'] = new Map()
    const post = batch<WireRequest>(requests => worker.postMessage(requests), process.nextTick)
    let sequence = 0
    const send: Send = (...request) => new Promise((resolve, reject) => {
      const id = ++sequence
      pending.set(id, { resolve, reject })
      post([id, ...request])
      worker.ref()
    })
    slots.push({ worker, pending, send })

    worker.on('message', (replies: WireReply[]) => {
      idle.refresh()
      for (const [id, reply, error] of replies) {
        const task = pending.get(id)
        pending.delete(id)
        if (error) task?.reject(error)
        else task?.resolve(reply)
      }
      if (!pending.size) worker.unref()
    })
    worker.unref() // Not before listening for messages, which undoes it.
    const fail = (error: Error) => {
      Atomics.store(ready, index, 0)
      for (const task of pending.values()) task.reject(error)
      pending.clear()
    }
    worker.once('error', error => { broken = true; fail(error) })
    worker.once('exit', () => fail(new Error('HTTP/2 worker exited')))
  }

  // Never retire a pool while a command is waiting for its response.
  const idle = setTimeout(() => {
    if (slots.some(slot => slot.pending.size)) {
      idle.refresh()
      return
    }
    pools.delete(key)
    for (const slot of slots) void slot.worker.terminate()
  }, IDLE_MS)
  idle.unref()

  const select = () => {
    let best: Slot | undefined
    slots.forEach((slot, index) => {
      if (Atomics.load(ready, index) && (!best || slot.pending.size < best.pending.size)) best = slot
    })
    // Workers that never connect are replaced once the timer runs out.
    if (best) idle.refresh()
    return best?.send
  }
  pools.set(key, select)
  return select
}

function runWorker(port: MessagePort, { origin, healthPath, ready, index }: WorkerInit) {
  const h2 = process.getBuiltinModule?.('node:http2') as typeof import('node:http2')
  const reply = batch<WireReply>(replies => port.postMessage(replies), setImmediate)

  port.on('message', (requests: WireRequest[]) => {
    for (const [id, ...request] of requests) {
      requestHttp2(h2, origin, ...request).then(res => reply([id, res]), error => reply([id, null, error]))
    }
  })

  for (const session of preconnect(h2, origin, healthPath)) {
    session.once('connect', () => {
      if (session.alpnProtocol !== 'h2' || Atomics.exchange(ready, index, 1)) return
      // A new thread runs slowly at first, so warm it up before the first real burst.
      for (let i = 0; i < WARMUP_REQUESTS; i++) requestHttp2(h2, origin, healthPath, 'GET', '').catch(() => {})
    })
  }
}

const threads = typeof process !== 'undefined' ? process.getBuiltinModule?.('node:worker_threads') : undefined
if (threads && !threads.isMainThread && threads.parentPort && (threads.workerData as Partial<WorkerInit> | null)?.kedgePool) {
  runWorker(threads.parentPort, threads.workerData as WorkerInit)
}
