import { setTimeout as delay } from 'node:timers/promises'
import { defineProvider, InstanceSizeError } from '@computesdk/provider'
import type { ProcessRuntimeOptions } from '@computesdk/provider'
import Dedalus, { APIError, NotFoundError } from 'dedalus'

export interface DedalusConfig extends ProcessRuntimeOptions {
  apiKey?: string
  autosleep?: string
  storageGiB?: number
}

const commandTimeout = 300_000

function validateTimeout(ms: number) {
  if (!Number.isSafeInteger(ms) || ms <= 0 || ms > 2_147_483_647 - 30_000) {
    throw new RangeError('Dedalus requires a positive command timeout within the Node timer range')
  }
}

interface Machine {
  machine_id: string
  createdAt: Date
  timeout: number
}

function handle(machine_id: string, createdAt: Date, timeout = commandTimeout) {
  return { instanceId: machine_id, instance: { machine_id, createdAt, timeout } }
}

async function waitFor(client: Dedalus, machine_id: string, target: 'running' | 'sleeping', signal?: AbortSignal) {
  const deadline = AbortSignal.timeout(120_000)
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
  for (;;) {
    const { status } = await client.machines.retrieve({ machine_id }, { signal: stop })
    if (status.phase === target) return
    if (['failed', 'destroying', 'destroyed'].includes(status.phase)) {
      throw new Error(`Dedalus machine ${machine_id}: ${status.phase} (${status.reason})`)
    }
    await delay(500, undefined, { signal: stop })
  }
}

export function dedalus(config: DedalusConfig = {}) {
  // Keep the control-plane credential out of the native handle and guest environment.
  const environments = new WeakMap<Machine, Record<string, string>>()
  let sdk: Dedalus | undefined
  function client() {
    const apiKey = config.apiKey ?? process.env.DEDALUS_API_KEY
    if (!apiKey?.trim()) throw new Error('Set DEDALUS_API_KEY or pass apiKey to dedalus()')
    return sdk ??= new Dedalus({ apiKey, browserToken: null, xAPIKey: null })
  }

  async function destroy(machine_id: string) {
    try {
      await client().machines.delete({ machine_id })
    } catch (error) {
      if (!(error instanceof NotFoundError)) throw error
    }
  }

  return defineProvider<Machine, ProcessRuntimeOptions>({
    name: 'dedalus',
    sizes: (_, { vcpus, memoryMiB }, opts) => {
      if (opts?.vcpus !== undefined || opts?.memoryMiB !== undefined) {
        throw new InstanceSizeError('conflict', 'Use sizeClass or explicit vcpus and memoryMiB')
      }
      return { status: 'supported', nativeOptions: { vcpus, memoryMiB }, resolved: { vcpus, memoryMiB } }
    },
    methods: {
      instances: {
        async create(_, options = {}) {
          if (options.timeout !== undefined) validateTimeout(options.timeout)
          if (options.snapshotId || options.volumes?.length) {
            throw new Error('Dedalus does not support snapshots or volume mounts')
          }
          if (typeof options.egress === 'string' || Array.isArray(options.egress)) {
            throw new Error('Dedalus does not support native egress rules')
          }
          options.signal?.throwIfAborted()
          const createdAt = new Date()
          const { machine_id } = await client().machines.create({
            vcpu: options.vcpus ?? 1,
            memory_mib: options.memoryMiB ?? 1024,
            storage_gib: config.storageGiB ?? 10,
            autosleep: config.autosleep ?? '300s',
            image_id: options.templateId ?? options.image,
          }).catch((error: unknown) => {
            // A lost create response could leave a billable VM. Don't retry on a second provider.
            if (error instanceof APIError && (!error.status || error.status >= 500 || error.status === 408)) {
              throw Object.assign(error, { fallback: false })
            }
            throw error
          })
          try {
            await waitFor(client(), machine_id, 'running', options.signal)
            const result = handle(machine_id, createdAt, options.timeout)
            if (options.envs) environments.set(result.instance, { ...options.envs })
            return result
          } catch (error) {
            try {
              await destroy(machine_id)
            } catch (cleanup) {
              throw Object.assign(new AggregateError([error, cleanup], `Failed to clean up Dedalus machine ${machine_id}`), { fallback: false })
            }
            throw error
          }
        },

        async getById(_, id) {
          try {
            const machine = await client().machines.retrieve({ machine_id: id })
            if (machine.desired_state === 'destroyed') return null
            // Only the list endpoint returns the actual creation timestamp.
            return handle(id, new Date(machine.status.last_transition_at))
          } catch (error) {
            if (error instanceof NotFoundError) return null
            throw error
          }
        },

        async list() {
          const machines = []
          for await (const item of client().machines.list()) {
            if (item.desired_state !== 'destroyed') machines.push(handle(item.machine_id, new Date(item.created_at)))
          }
          return machines
        },

        destroy: (_, id) => destroy(id),
        pauseCapabilities: { memory: false },
        async pause({ machine_id }) {
          await client().machines.sleep({ machine_id })
          await waitFor(client(), machine_id, 'sleeping')
        },
        async resume({ machine_id }) {
          await client().machines.wake({ machine_id })
          await waitFor(client(), machine_id, 'running')
        },

        async getInfo({ machine_id, createdAt, timeout }) {
          const { status: { phase }, vcpu, memory_mib, storage_gib } = await client().machines.retrieve({ machine_id })
          return {
            id: machine_id, provider: 'dedalus', createdAt, timeout,
            status: phase === 'running' ? 'running' : phase === 'failed' ? 'error' : 'stopped',
            metadata: { phase, vcpu, memory_mib, storage_gib },
          }
        },

        async runCommand(machine, command, options = {}) {
          const { machine_id } = machine
          const started = Date.now()
          const timeout_ms = options.timeout ?? machine.timeout
          validateTimeout(timeout_ms)
          const exec = client().machines.executions
          let job = await exec.create({
            machine_id, command: ['/bin/bash', '-c', command], timeout_ms,
            cwd: options.cwd ?? '/root', env: { ...environments.get(machine), ...options.env },
          })
          const ref = { machine_id, execution_id: job.execution_id }
          const elapsed = () => Date.now() - started
          if (options.background) return { stdout: '', stderr: '', exitCode: 0, durationMs: elapsed() }

          const signal = AbortSignal.timeout(timeout_ms + 30_000)
          while (['wake_in_progress', 'queued', 'running'].includes(job.status)) {
            await delay(job.retry_after_ms || 200, undefined, { signal })
            job = await exec.retrieve(ref, { signal })
          }
          if (job.error_code === 'execution_timed_out') {
            return { stdout: '', stderr: 'Command timed out', exitCode: 124, durationMs: elapsed() }
          }
          if (job.exit_code == null) {
            throw new Error(`Dedalus execution ${job.execution_id}: ${job.error_code ?? job.status}`)
          }
          const output = await exec.output(ref)
          if (output.stdout_truncated || output.stderr_truncated) {
            throw new Error(`Dedalus execution ${job.execution_id} output truncated`)
          }
          return {
            stdout: output.stdout ?? '', stderr: output.stderr ?? '',
            exitCode: job.exit_code, durationMs: elapsed(),
          }
        },

        async getUrl({ machine_id }, { port, protocol = 'https', public: publish = false }) {
          if (!['https', 'wss'].includes(protocol)) throw new Error('Dedalus supports HTTPS and WSS only')
          const ports = client().machines.ports
          const visibility = publish ? 'public' : 'private'
          async function findPort() {
            for await (const item of ports.list({ machine_id })) {
              if (item.port === port) return item
            }
            return ports.create({ machine_id, port, visibility })
          }
          const link = await findPort()
          if (link.visibility !== visibility) throw new Error('Existing Dedalus port has different visibility')
          if (!link.url) throw new Error(`Dedalus port ${port} has no URL (${link.status})`)
          const url = new URL(link.url)
          url.protocol = protocol
          return url.toString()
        },
      },
    },
  })({ processRuntime: config.processRuntime })
}
