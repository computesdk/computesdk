/**
 * @computesdk/brezel — Brezel provider for ComputeSDK.
 *
 * Brezel supplies self-hosted Firecracker sandboxes backed by a prequalified,
 * immutable environment revision. The provider deliberately does not build or
 * mutate an environment on the benchmark path.
 *
 * @see https://github.com/infercrane/brezel
 */

import { BrezelClient, BrezelError, Sandbox } from '@infercrane/brezel'
import { defineProvider, runCommandViaShell, TIMEOUT_EXIT_CODE } from '@computesdk/provider'

import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  RunCommandOptions,
  InstanceInfo,
} from '@computesdk/provider'

export interface BrezelConfig {
  /** Project-scoped service token. Falls back to BREZEL_API_KEY. */
  apiKey?: string
  /** HTTPS API endpoint. Falls back to BREZEL_API_URL. */
  baseUrl?: string
  /** Brezel project boundary. Falls back to BREZEL_PROJECT_ID. */
  project?: string
  /** Prequalified immutable environment revision. Falls back to BREZEL_ENVIRONMENT_REVISION. */
  environmentRevision?: string
  /** Permit outbound internet access for created sandboxes. */
  allowInternet?: boolean
  /** API operation timeout in milliseconds. */
  apiTimeoutMs?: number
}

type ConfigWithClient = BrezelConfig & { __client?: BrezelClient }

const DEFAULT_TIMEOUT_MS = 300_000
const DELETE_TIMEOUT_MS = 120_000
/**
 * The longest one command request runs: Brezel's node relay has "one hour for
 * command output and duration" as a hard ceiling
 * (https://github.com/infercrane/brezel/blob/main/docs/API.md). A foreground
 * command with no timeout, or a longer one, runs as a shell job instead.
 */
const MAX_EXEC_TIMEOUT_MS = 3_600_000
const POLL_INTERVAL_MS = 100
const MIN_SANDBOX_TTL_MS = 30_000
const MAX_SANDBOX_TTL_MS = 2_592_000_000

const sandboxTimeouts = new WeakMap<Sandbox, number>()
const sandboxClients = new WeakMap<Sandbox, BrezelClient>()

function required(value: string | undefined, variable: string): string {
  if (!value) throw new Error(`Missing ${variable}. Provide it in config or set ${variable}.`)
  return value
}

function getClient(config: ConfigWithClient): BrezelClient {
  if (!config.__client) {
    config.__client = new BrezelClient({
      token: required(config.apiKey ?? process.env.BREZEL_API_KEY, 'BREZEL_API_KEY'),
      baseUrl: required(config.baseUrl ?? process.env.BREZEL_API_URL, 'BREZEL_API_URL'),
      project: required(config.project ?? process.env.BREZEL_PROJECT_ID, 'BREZEL_PROJECT_ID'),
      timeoutMs: config.apiTimeoutMs,
    })
  }
  return config.__client
}

function environmentRevision(config: BrezelConfig, options?: CreateInstanceOptions): string {
  return required(
    options?.templateId ?? config.environmentRevision ?? process.env.BREZEL_ENVIRONMENT_REVISION,
    'BREZEL_ENVIRONMENT_REVISION',
  )
}

function allowInternet(config: BrezelConfig): boolean {
  if (config.allowInternet !== undefined) return config.allowInternet
  const raw = process.env.BREZEL_ALLOW_INTERNET
  if (raw === undefined) return false
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new Error('BREZEL_ALLOW_INTERNET must be exactly true or false')
}

function terminal(status: unknown): boolean {
  return status === 'deleted' || status === 'expired'
}

function status(state: unknown): InstanceInfo['status'] {
  if (state === 'failed') return 'error'
  if (state === 'paused' || state === 'standby' || state === 'stopped' || terminal(state)) return 'stopped'
  return 'running'
}

function isMissing(error: unknown): boolean {
  return error instanceof BrezelError && error.status === 404
}

function resourceString(resource: Record<string, unknown>, name: string): string {
  const value = resource[name]
  if (typeof value !== 'string' || !value) {
    throw new Error(`Brezel sandbox response is missing ${name}`)
  }
  return value
}

function validateEnvironment(environment: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {}
  for (const [name, value] of Object.entries(environment ?? {})) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`Invalid environment variable name: ${JSON.stringify(name)}`)
    }
    result[name] = String(value)
  }
  return result
}

function createTimeout(options: CreateInstanceOptions | undefined): { timeoutMs: number; ttlSeconds: number } {
  const timeoutMs = options?.timeout ?? DEFAULT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error('Brezel sandbox timeout must be a positive finite number of milliseconds')
  }
  if (timeoutMs > MAX_SANDBOX_TTL_MS) {
    throw new Error(
      `Brezel sandbox timeout cannot exceed ${MAX_SANDBOX_TTL_MS} milliseconds (30 days)`,
    )
  }
  return {
    timeoutMs,
    ttlSeconds: Math.ceil(Math.max(timeoutMs, MIN_SANDBOX_TTL_MS) / 1000),
  }
}

function validateCreateOptions(options: CreateInstanceOptions | undefined): void {
  if (options?.snapshotId) throw new Error('Brezel snapshots are not exposed through ComputeSDK yet')
  if (options?.image) throw new Error('Use a prequalified Brezel environment revision instead of image')

  const environment = validateEnvironment(options?.envs)
  if (Object.keys(environment).length > 0) {
    throw new Error(
      'Brezel does not support durable create-time envs through ComputeSDK yet; ' +
      'set environment variables on runCommand instead.',
    )
  }
}

function commandArgv(command: string, background: boolean): string[] {
  if (!background) return ['/bin/sh', '-lc', command]
  // The command is passed as a positional argument rather than interpolated,
  // so shell metacharacters in the caller's command cannot alter this wrapper.
  return [
    '/bin/sh',
    '-lc',
    'nohup /bin/sh -lc "$1" sh >/dev/null 2>&1 </dev/null &',
    'sh',
    command,
  ]
}

async function sleep(milliseconds: number): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, milliseconds))
}

async function waitUntilDeleted(client: BrezelClient, id: string): Promise<void> {
  const deadline = Date.now() + DELETE_TIMEOUT_MS
  while (Date.now() < deadline) {
    try {
      const current = await client.sandbox(id)
      if (terminal(current.resource.state)) return
    } catch (error) {
      if (isMissing(error)) return
      throw error
    }
    await sleep(POLL_INTERVAL_MS)
  }
  throw new Error(`Timed out waiting for Brezel sandbox deletion: ${id}`)
}

export const brezel = defineProvider<Sandbox, ConfigWithClient>({
  name: 'brezel',
  methods: {
    instances: {
      // Every create sends ttlSeconds (5 minutes unless `timeout` says otherwise)
      // and refuses more than 30 days; the Brezel client has no call to extend it.
      lifetime: { defaultMs: DEFAULT_TIMEOUT_MS, maxMs: MAX_SANDBOX_TTL_MS },
      create: async (config: ConfigWithClient, options?: CreateInstanceOptions) => {
        validateCreateOptions(options)
        const { timeoutMs, ttlSeconds } = createTimeout(options)
        if (options?.signal?.aborted) throw options.signal.reason ?? new Error('Sandbox creation aborted')

        const sandbox = await getClient(config).createSandbox({
          environmentRevision: environmentRevision(config, options),
          ttlSeconds,
          allowInternet: allowInternet(config),
        })
        sandboxTimeouts.set(sandbox, timeoutMs)
        sandboxClients.set(sandbox, getClient(config))
        return { instance: sandbox, instanceId: sandbox.id }
      },

      getById: async (config: ConfigWithClient, sandboxId: string) => {
        try {
          const sandbox = await getClient(config).sandbox(sandboxId)
          if (terminal(sandbox.resource.state)) return null
          sandboxClients.set(sandbox, getClient(config))
          return { instance: sandbox, instanceId: sandboxId }
        } catch (error) {
          if (isMissing(error)) return null
          throw error
        }
      },

      list: async (config: ConfigWithClient) => {
        const client = getClient(config)
        const resources = await client.listSandboxes()
        const active = resources.filter(resource => !terminal(resource.state))
        return Promise.all(active.map(async resource => {
          const sandbox = await client.sandbox(resourceString(resource, 'id'))
          sandboxClients.set(sandbox, client)
          return { instance: sandbox, instanceId: sandbox.id }
        }))
      },

      destroy: async (config: ConfigWithClient, sandboxId: string) => {
        const client = getClient(config)
        try {
          const sandbox = await client.sandbox(sandboxId)
          await sandbox.delete()
        } catch (error) {
          if (!isMissing(error)) throw error
          return
        }
        await waitUntilDeleted(client, sandboxId)
      },

      runCommand,

      // Brezel streams command events over its management API. Registering the
      // same implementation here prevents ComputeSDK from bootstrapping its
      // generic in-sandbox SSE bridge when callbacks are requested.
      streamCommand: runCommand,

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        const client = sandboxClients.get(sandbox)
        if (!client) throw new Error(`Brezel client is unavailable for sandbox: ${sandbox.id}`)
        const current = await client.sandbox(sandbox.id)
        const resource = current.resource
        return {
          id: sandbox.id,
          provider: 'brezel',
          status: status(resource.state),
          createdAt: new Date(resourceString(resource, 'created_at')),
          timeout: sandboxTimeouts.get(sandbox) ?? DEFAULT_TIMEOUT_MS,
          metadata: {
            environmentRevision: resource.environment_revision,
            revision: resource.revision,
          },
        }
      },

      getUrl: async (sandbox: Sandbox, options: { port: number; protocol?: string }) => {
        const value = await sandbox.preview(options.port)
        if (!options.protocol) return value
        const url = new URL(value)
        url.protocol = `${options.protocol}:`
        return url.toString()
      },

      getInstance: (sandbox: Sandbox) => sandbox,

      filesystem: {
        readFile: async (sandbox: Sandbox, path: string): Promise<string> => {
          return new TextDecoder('utf-8', { fatal: true }).decode(await sandbox.readFile(path))
        },

        writeFile: async (sandbox: Sandbox, path: string, content: string): Promise<void> => {
          await sandbox.writeFile(path, content)
        },

        mkdir: async (sandbox: Sandbox, path: string): Promise<void> => {
          await sandbox.run(['mkdir', '-p', '--', path], { check: true })
        },

        readdir: async (sandbox: Sandbox, path: string): Promise<FileEntry[]> => {
          const result = await sandbox.run([
            'find', path, '-mindepth', '1', '-maxdepth', '1',
            '-printf', '%f\\0%y\\0%s\\0%T@\\0',
          ], { check: true })
          const values = result.stdoutText.split('\0')
          const entries: FileEntry[] = []
          for (let offset = 0; offset + 3 < values.length; offset += 4) {
            if (!values[offset]) continue
            entries.push({
              name: values[offset],
              type: values[offset + 1] === 'd' ? 'directory' : 'file',
              size: Number.parseInt(values[offset + 2], 10) || 0,
              modified: new Date(Number.parseFloat(values[offset + 3]) * 1000),
            })
          }
          return entries
        },

        exists: async (sandbox: Sandbox, path: string): Promise<boolean> => {
          const result = await sandbox.run(['/bin/sh', '-c', 'test -e "$1"', 'sh', path])
          return result.exitCode === 0
        },

        remove: async (sandbox: Sandbox, path: string): Promise<void> => {
          await sandbox.run(['rm', '-rf', '--', path], { check: true })
        },
      },
    },
  },
})

async function runCommand(
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const timeoutMs = options?.timeout || undefined
  if (timeoutMs !== undefined && !Number.isFinite(timeoutMs)) {
    throw new Error('Brezel command timeout must be a positive finite number of milliseconds')
  }
  if (!options?.background && (timeoutMs === undefined || timeoutMs > MAX_EXEC_TIMEOUT_MS)) {
    return runCommandViaShell((cmd, opts) => runOnce(sandbox, cmd, opts), command, { ...options, timeout: timeoutMs })
  }
  return runOnce(sandbox, command, options)
}

/**
 * One command request. Brezel requires `timeout_seconds` and stops the command
 * at it; that (a failed exit, or a stream cut at the deadline) is exit code 124.
 */
async function runOnce(
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions,
): Promise<CommandResult> {
  const startedAt = performance.now()
  // Only a background launch (which returns at once) comes here without a timeout.
  const timeoutMs = options?.timeout || DEFAULT_TIMEOUT_MS
  const timedOut = () => !options?.background && performance.now() - startedAt >= timeoutMs

  const stdoutDecoder = new TextDecoder()
  const stderrDecoder = new TextDecoder()
  let result: Awaited<ReturnType<Sandbox['run']>>
  try {
    result = await sandbox.run(commandArgv(command, options?.background ?? false), {
      cwd: options?.cwd,
      env: validateEnvironment(options?.env),
      timeoutSeconds: Math.max(1, Math.ceil(timeoutMs / 1000)),
      onEvent: event => {
        if ((event.type === 'stdout' || event.type === 'stderr') && typeof event.data === 'string') {
          const chunk = Buffer.from(event.data, 'base64')
          if (event.type === 'stdout') options?.onStdout?.(stdoutDecoder.decode(chunk, { stream: true }))
          else options?.onStderr?.(stderrDecoder.decode(chunk, { stream: true }))
        }
      },
    })
  } catch (error) {
    // The request ends at timeout + 5 s; a stream cut at the deadline is the timeout, not a failure.
    if (timedOut()) {
      return { stdout: '', stderr: `Command timed out after ${timeoutMs}ms`, exitCode: TIMEOUT_EXIT_CODE, durationMs: performance.now() - startedAt }
    }
    throw error
  }
  options?.onStdout?.(stdoutDecoder.decode())
  options?.onStderr?.(stderrDecoder.decode())
  return {
    stdout: result.stdoutText,
    stderr: result.stderrText,
    exitCode: result.exitCode !== 0 && timedOut() ? TIMEOUT_EXIT_CODE : result.exitCode,
    durationMs: performance.now() - startedAt,
  }
}
