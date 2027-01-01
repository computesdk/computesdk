import { describe, it, expect, vi, afterEach } from 'vitest'
import { defineProvider } from '../factory.js'
import type { CommandResult, RunCommandOptions, SandboxInfo } from '../types/index.js'

const {
  daemonSeedScriptCommand,
  parseSeedInvocationOutput,
} = vi.hoisted(() => ({
  daemonSeedScriptCommand: vi.fn(),
  parseSeedInvocationOutput: vi.fn(),
}))

vi.mock('daemond', () => ({
  daemonSeedScriptCommand,
  parseSeedInvocationOutput,
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
})

describe('Factory', () => {
  describe('defineProvider', () => {
    it('should create a provider factory function', () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-123', status: 'running' },
          sandboxId: 'test-123'
        }),
        getById: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-123', status: 'running' },
          sandboxId: 'test-123'
        }),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: 'Command output',
          stderr: '',
          exitCode: 0,
          durationMs: 50
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-123',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000,
          metadata: {}
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-123-3000.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      expect(typeof providerFactory).toBe('function')

      // Create provider instance
      const config = { apiKey: 'test-key' }
      const provider = providerFactory(config)

      expect(provider.name).toBe('mock')
      expect(provider.sandbox).toBeDefined()
      expect(typeof provider.sandbox.create).toBe('function')
      expect(typeof provider.sandbox.getById).toBe('function')
      expect(typeof provider.sandbox.list).toBe('function')
      expect(typeof provider.sandbox.destroy).toBe('function')
    })

    it('should create sandbox instances with core methods', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-123', status: 'running' },
          sandboxId: 'test-123'
        }),
        getById: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-123', status: 'running' },
          sandboxId: 'test-123'
        }),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: 'ls output',
          stderr: '',
          exitCode: 0,
          durationMs: 50
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-123',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-123-3000.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const config = { apiKey: 'test-key' }
      const provider = providerFactory(config)
      const sandbox = await provider.sandbox.create()

      expect(sandbox.sandboxId).toBe('test-123')
      expect(typeof sandbox.runCommand).toBe('function')
      expect(typeof sandbox.getInfo).toBe('function')
      expect(typeof sandbox.destroy).toBe('function')

      const commandResult = await sandbox.runCommand('ls')
      expect(commandResult.stdout).toBe('ls output')
      expect(commandResult.exitCode).toBe(0)

      const info = await sandbox.getInfo()
      expect(info.id).toBe('test-123')
      expect(info.provider).toBe('mock')

      // Test getUrl method
      const url = await sandbox.getUrl({ port: 3000 })
      expect(url).toBe('https://test-123-3000.mock.dev')
      expect(methods.getUrl).toHaveBeenCalledWith(
        { id: 'test-123', status: 'running' },
        { port: 3000 }
      )
    })

    it('should call getUrl with protocol option', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-456', status: 'running' },
          sandboxId: 'test-456'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 50
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-456',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('wss://test-456-8080.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()

      const url = await sandbox.getUrl({ port: 8080, protocol: 'wss' })
      expect(url).toBe('wss://test-456-8080.mock.dev')
      expect(methods.getUrl).toHaveBeenCalledWith(
        { id: 'test-456', status: 'running' },
        { port: 8080, protocol: 'wss' }
      )
    })

    it('passes newToken only to a provider that replaces URL tokens', async () => {
      const methods = (replacesUrlTokens?: boolean) => ({
        create: vi.fn().mockResolvedValue({ sandbox: { id: 'test-789', status: 'running' }, sandboxId: 'test-789' }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn(),
        getInfo: vi.fn(),
        getUrl: vi.fn().mockResolvedValue('https://test-789-3000.mock.dev/?token=new'),
        ...(replacesUrlTokens ? { replacesUrlTokens } : {}),
      })

      const plain = methods()
      const plainSandbox = await defineProvider({ name: 'mock', methods: { sandbox: plain } })({ apiKey: 'k' }).sandbox.create()
      await expect(plainSandbox.getUrl({ port: 3000, newToken: true })).rejects.toThrow("can't replace a port URL's token")
      expect(plain.getUrl).not.toHaveBeenCalled()

      const tokens = methods(true)
      const tokenSandbox = await defineProvider({ name: 'mock', methods: { sandbox: tokens } })({ apiKey: 'k' }).sandbox.create()
      expect(await tokenSandbox.getUrl({ port: 3000, newToken: true })).toBe('https://test-789-3000.mock.dev/?token=new')
      expect(tokens.getUrl).toHaveBeenCalledWith({ id: 'test-789', status: 'running' }, { port: 3000, newToken: true })
    })

    it('should run command through daemon transport when callbacks are provided', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-789', status: 'running' },
          sandboxId: 'test-789'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: 'daemon invocation output',
          stderr: '',
          exitCode: 0,
          durationMs: 35
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-789',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-789-3000.mock.dev')
      }

      daemonSeedScriptCommand.mockReturnValue('node -e "seed" "pwd"')
      parseSeedInvocationOutput.mockReturnValue({
        token: 'tok',
        requestId: 'req_1',
        daemon: { reused: true, pid: 1, sseUrl: 'http://127.0.0.1:33937/events?token=tok' },
        command: {
          exitCode: 0,
          signal: null,
          stdout: '/workspace\n',
          stderr: '',
          combined: '/workspace\n',
        },
      })

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()
      const onStdout = vi.fn()
      const onStderr = vi.fn()
      const result = await sandbox.runCommand('pwd', {
        cwd: '/workspace',
        timeout: 12,
        onStdout,
        onStderr,
      })

      expect(daemonSeedScriptCommand).toHaveBeenNthCalledWith(
        1,
        { ssePort: 38989 },
        {
          command: 'sh',
          args: ['-lc', 'true'],
          cwd: '/workspace',
          env: undefined,
          timeoutMs: 12,
          requestId: expect.any(String),
        }
      )
      expect(daemonSeedScriptCommand).toHaveBeenNthCalledWith(
        2,
        { ssePort: 38989 },
        {
          command: 'sh',
          args: ['-lc', 'pwd'],
          cwd: '/workspace',
          env: undefined,
          timeoutMs: 12,
          requestId: expect.any(String),
        }
      )
      expect(methods.runCommand).toHaveBeenNthCalledWith(
        2,
        { id: 'test-789', status: 'running' },
        'node -e "seed" "pwd"',
        {
          cwd: '/workspace',
          timeout: 12,
        }
      )
      expect(parseSeedInvocationOutput).toHaveBeenCalledWith('daemon invocation output')
      expect(result).toEqual({
        stdout: '/workspace\n',
        stderr: '',
        exitCode: 0,
        durationMs: 35,
      })
      expect(onStdout).toHaveBeenCalledWith('/workspace\n')
      expect(onStderr).not.toHaveBeenCalled()
    })

    it('should reject streaming callbacks when background is true', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-790', status: 'running' },
          sandboxId: 'test-790'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 1
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-790',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-790-3000.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()

      await expect(
        sandbox.runCommand('pwd', { onStdout: vi.fn(), background: true })
      ).rejects.toThrow('runCommand with streaming callbacks does not support background mode.')
    })

    it('should stream through the provider when it implements streamCommand', async () => {
      const streamCommand = vi.fn(async (_sandbox: unknown, _command: string, options: RunCommandOptions) => {
        options.onStdout?.('tick 1\n')
        options.onStdout?.('tick 2\n')
        return { stdout: 'tick 1\ntick 2\n', stderr: '', exitCode: 0, durationMs: 9 } as CommandResult
      })
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-791', status: 'running' },
          sandboxId: 'test-791'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn(),
        streamCommand,
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-791',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn()
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()
      const onStdout = vi.fn()
      const result = await sandbox.runCommand('pwd', { onStdout })

      expect(onStdout).toHaveBeenNthCalledWith(1, 'tick 1\n')
      expect(onStdout).toHaveBeenNthCalledWith(2, 'tick 2\n')
      expect(result.stdout).toBe('tick 1\ntick 2\n')
      // No daemon seeded, and no port asked for: the provider's own API carried it.
      expect(methods.runCommand).not.toHaveBeenCalled()
      expect(methods.getUrl).not.toHaveBeenCalled()
      expect(daemonSeedScriptCommand).not.toHaveBeenCalled()
    })

    it('should not fail daemon command when provider cannot expose SSE URL', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-792', status: 'running' },
          sandboxId: 'test-792'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: 'daemon invocation output',
          stderr: '',
          exitCode: 0,
          durationMs: 21
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-792',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockRejectedValue(new Error('port not exposed'))
      }

      daemonSeedScriptCommand.mockReturnValue('node -e "seed" "echo hi"')
      parseSeedInvocationOutput.mockReturnValue({
        token: 'tok',
        requestId: 'req_2',
        daemon: { reused: true, pid: 42, sseUrl: 'http://127.0.0.1:33937/events?token=tok' },
        command: {
          exitCode: 0,
          signal: null,
          stdout: 'hi\n',
          stderr: '',
          combined: 'hi\n',
        },
      })

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()
      const onStdout = vi.fn()
      const result = await sandbox.runCommand('echo hi', { onStdout })

      expect(result.stdout).toBe('hi\n')
      expect(onStdout).toHaveBeenCalledWith('hi\n')
    })

    it('should derive daemon SSE URL host via getUrl', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-793', status: 'running' },
          sandboxId: 'test-793'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: 'daemon invocation output',
          stderr: '',
          exitCode: 0,
          durationMs: 18
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-793',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://derived.mock.dev')
      }

      daemonSeedScriptCommand.mockReturnValue('node -e "seed" "echo hi"')
      parseSeedInvocationOutput.mockReturnValue({
        token: 'tok',
        requestId: 'req_3',
        daemon: { reused: false, pid: 99, sseUrl: 'https://evil.example:33937/events?token=tok' },
        command: {
          exitCode: 0,
          signal: null,
          stdout: 'safe\n',
          stderr: '',
          combined: 'safe\n',
        },
      })

      const fetchMock = vi.fn()
      vi.stubGlobal('fetch', fetchMock as any)

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()
      const onStdout = vi.fn()
      const result = await sandbox.runCommand('echo hi', { onStdout })

      expect(result.stdout).toBe('safe\n')
      expect(onStdout).toHaveBeenCalledWith('safe\n')
      expect(methods.getUrl).toHaveBeenCalledWith(
        { id: 'test-793', status: 'running' },
        { port: 33937 }
      )
      expect(fetchMock).toHaveBeenCalledWith('https://derived.mock.dev/events?token=tok', expect.any(Object))
    })

    it('should throw AbortError when signal is already aborted before create', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-abort', status: 'running' },
          sandboxId: 'test-abort'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 1
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-abort',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-abort-3000.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const controller = new AbortController()
      controller.abort()

      await expect(provider.sandbox.create({ signal: controller.signal })).rejects.toThrow('The operation was aborted.')
      expect(methods.create).not.toHaveBeenCalled()
    })

    it('should destroy sandbox and throw AbortError when signal aborts during create', async () => {
      const methods = {
        create: vi.fn().mockImplementation(async () => {
          // Simulate creation completing after abort
          return {
            sandbox: { id: 'test-orphan', status: 'running' },
            sandboxId: 'test-orphan'
          }
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 1
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-orphan',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-orphan-3000.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const controller = new AbortController()
      const createPromise = provider.sandbox.create({ signal: controller.signal })
      controller.abort()

      await expect(createPromise).rejects.toThrow('The operation was aborted.')
      expect(methods.create).toHaveBeenCalled()
      expect(methods.destroy).toHaveBeenCalledWith({ apiKey: 'test-key' }, 'test-orphan')
    })

    it('should reject immediately when abort fires during slow create and clean up the sandbox', async () => {
      let resolveCreate: (value: any) => void
      const createPromise = new Promise<any>((resolve) => {
        resolveCreate = resolve
      })
      const methods = {
        create: vi.fn().mockReturnValue(createPromise),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi.fn().mockResolvedValue({
          stdout: '',
          stderr: '',
          exitCode: 0,
          durationMs: 1
        } as CommandResult),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-slow',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-slow-3000.mock.dev')
      }

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const controller = new AbortController()
      const promise = provider.sandbox.create({ signal: controller.signal })

      controller.abort()
      await expect(promise).rejects.toThrow('The operation was aborted.')
      expect(methods.create).toHaveBeenCalled()

      // Resolve the provider promise after abort — cleanup should still run
      resolveCreate!({ sandbox: { id: 'test-slow' }, sandboxId: 'test-slow' })
      await new Promise((resolve) => setTimeout(resolve, 10))
      expect(methods.destroy).toHaveBeenCalledWith({ apiKey: 'test-key' }, 'test-slow')
    })

    it('should stream daemon stdout and stderr when daemon SSE is available', async () => {
      const methods = {
        create: vi.fn().mockResolvedValue({
          sandbox: { id: 'test-791', status: 'running' },
          sandboxId: 'test-791'
        }),
        getById: vi.fn().mockResolvedValue(null),
        list: vi.fn().mockResolvedValue([]),
        destroy: vi.fn().mockResolvedValue(undefined),
        runCommand: vi
          .fn()
          .mockResolvedValueOnce({
            stdout: 'first',
            stderr: '',
            exitCode: 0,
            durationMs: 4
          } as CommandResult)
          .mockImplementationOnce(async () => {
            await new Promise(resolve => setTimeout(resolve, 10))
            return {
              stdout: 'second',
              stderr: '',
              exitCode: 0,
              durationMs: 6
            } as CommandResult
          }),
        getInfo: vi.fn().mockResolvedValue({
          id: 'test-791',
          provider: 'mock',
          status: 'running',
          createdAt: new Date(),
          timeout: 300000
        } as SandboxInfo),
        getUrl: vi.fn().mockResolvedValue('https://test-791-3000.mock.dev')
      }

      let latestRequestId = 'req_1'
      daemonSeedScriptCommand.mockImplementation((_config, payload: any) => {
        if (payload && typeof payload === 'object' && payload.requestId) {
          latestRequestId = payload.requestId
        }
        return 'node -e "seed" "echo hi"'
      })
      parseSeedInvocationOutput
        .mockImplementationOnce(() => ({
          token: 'tok',
          requestId: 'req_0',
          daemon: { reused: false, pid: 42, sseUrl: 'http://127.0.0.1:33937/events?token=tok' },
          command: {
            exitCode: 0,
            signal: null,
            stdout: '',
            stderr: '',
            combined: '',
          },
        }))
        .mockImplementationOnce(() => ({
          token: 'tok',
          requestId: latestRequestId,
          daemon: { reused: true, pid: 42, sseUrl: 'http://127.0.0.1:33937/events?token=tok' },
          command: {
            exitCode: 0,
            signal: null,
            stdout: 'final\n',
            stderr: 'final err\n',
            combined: 'final\nfinal err\n',
          },
        }))

      const encoder = new TextEncoder()
      const fetchMock = vi.fn().mockImplementation(async () => {
        const requestIdForThisStream = latestRequestId
        return {
          ok: true,
          status: 200,
          body: new ReadableStream({
            start(controller) {
              const ssePayload = [
                `data: {"type":"command.stdout","requestId":"${requestIdForThisStream}","data":{"chunk":"chunk-a\\n"}}\n\n`,
                `data: {"type":"command.stderr","requestId":"${requestIdForThisStream}","data":{"chunk":"err-a\\n"}}\n\n`,
              ].join('')
              controller.enqueue(encoder.encode(ssePayload))
              controller.close()
            },
            cancel() {
              // noop
            },
          }),
        }
      })
      vi.stubGlobal('fetch', fetchMock as any)

      const providerFactory = defineProvider({
        name: 'mock',
        methods: { sandbox: methods }
      })

      const provider = providerFactory({ apiKey: 'test-key', processRuntime: 'daemond' })
      const sandbox = await provider.sandbox.create()

      const onStdout = vi.fn()
      const onStderr = vi.fn()
      await sandbox.runCommand('echo hi', {
        onStdout,
        onStderr,
      })

      expect(methods.getUrl).toHaveBeenCalledWith(
        { id: 'test-791', status: 'running' },
        { port: 33937 }
      )
      expect(fetchMock).toHaveBeenCalledWith('https://test-791-3000.mock.dev/events?token=tok', expect.any(Object))
      expect(onStdout).toHaveBeenCalledWith('chunk-a\n')
      expect(onStderr).toHaveBeenCalledWith('err-a\n')
    })
  })
})

describe('pause/resume and snapshot capabilities', () => {
  const base = () => ({
    create: vi.fn().mockResolvedValue({ sandbox: { id: 'v1' }, sandboxId: 'p-1' }),
    getById: vi.fn().mockResolvedValue(null),
    list: vi.fn().mockResolvedValue([]),
    destroy: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, durationMs: 1 } as CommandResult),
    getInfo: vi.fn(),
    getUrl: vi.fn(),
    getInstance: (native: any) => native,
  })

  it('omits pause/resume when the provider has none', async () => {
    const provider = defineProvider({ name: 'mock', methods: { sandbox: base() } })({})
    const instance = await provider.sandbox.create()
    expect(instance.pause).toBeUndefined()
    expect(instance.resume).toBeUndefined()
    expect(provider.sandbox.pause).toBeUndefined()
  })

  it('wires native pause/resume and swaps in the handle resume returns', async () => {
    const pause = vi.fn().mockResolvedValue(undefined)
    const resume = vi.fn().mockResolvedValue({ id: 'v2' })
    const provider = defineProvider({
      name: 'mock',
      methods: { sandbox: { ...base(), pause, resume, pauseCapabilities: { memory: true } } },
    })({})
    const instance = await provider.sandbox.create()
    expect(provider.sandbox.pause).toEqual({ memory: true })
    await instance.pause!()
    expect(pause).toHaveBeenCalledWith({ id: 'v1' })
    await instance.resume!()
    expect(resume).toHaveBeenCalledWith({ id: 'v1' })
    expect(instance.getInstance()).toEqual({ id: 'v2' })
  })

  it('surfaces declared snapshot capabilities', () => {
    const capabilities = { scope: 'volume' as const, path: '/workspace', memory: false, destroysSource: true }
    const provider = defineProvider({
      name: 'mock',
      methods: {
        sandbox: base(),
        snapshot: { create: vi.fn(), list: vi.fn(), delete: vi.fn(), capabilities },
      },
    })({})
    expect(provider.snapshot?.capabilities).toEqual(capabilities)
  })

  it('wires lifetime extension and derives extendable', async () => {
    const extendLifetime = vi.fn().mockResolvedValue(undefined)
    const deadline = new Date('2026-12-17T15:00:00Z')
    const getExpiresAt = vi.fn().mockResolvedValue(deadline)
    const provider = defineProvider({
      name: 'mock',
      methods: { sandbox: { ...base(), lifetime: { defaultMs: 300000, maxMs: 86400000 }, extendLifetime, getExpiresAt } },
    })({})
    expect(provider.sandbox.lifetime).toEqual({ defaultMs: 300000, maxMs: 86400000, extendable: true })
    const instance = await provider.sandbox.create()
    await instance.extendLifetime!(60000)
    expect(extendLifetime).toHaveBeenCalledWith({ id: 'v1' }, 60000)
    expect(await instance.getExpiresAt!()).toBe(deadline)
    expect(getExpiresAt).toHaveBeenCalledWith({ id: 'v1' })

    // An extend the caller can't size: refused when the provider is defined.
    expect(() => defineProvider({
      name: 'mock',
      methods: { sandbox: { ...base(), lifetime: { maxMs: 3600000 }, extendLifetime } },
    })({})).toThrow(/extendLifetime needs getExpiresAt/)

    const fixed = defineProvider({ name: 'mock', methods: { sandbox: { ...base(), lifetime: { maxMs: 3600000 } } } })({})
    expect(fixed.sandbox.lifetime).toEqual({ maxMs: 3600000, extendable: false })
    expect((await fixed.sandbox.create()).extendLifetime).toBeUndefined()
  })

  it('passes an explicit no-limit lifetime through and refuses one with a max too', () => {
    const forever = defineProvider({ name: 'mock', methods: { sandbox: { ...base(), lifetime: { unbounded: true } } } })({})
    expect(forever.sandbox.lifetime).toEqual({ unbounded: true, extendable: false })
    // A max and "no limit" contradict each other; the declaration is a bug.
    expect(() =>
      defineProvider({ name: 'mock', methods: { sandbox: { ...base(), lifetime: { maxMs: 3600000, unbounded: true } as any } } })({}),
    ).toThrow(/maxMs.*unbounded/)
  })

  it('exposes waitUntilReady for eventually-ready snapshots', async () => {
    const waitUntilReady = vi.fn().mockResolvedValue(undefined)
    const provider = defineProvider({
      name: 'mock',
      methods: {
        sandbox: base(),
        snapshot: {
          create: vi.fn(), list: vi.fn(), delete: vi.fn(), waitUntilReady,
          capabilities: { scope: 'rootfs', memory: true, destroysSource: false, readiness: 'eventual' },
        },
      },
    })({ token: 't' })
    await provider.snapshot!.waitUntilReady!('snap-1', { timeoutMs: 1000 })
    expect(waitUntilReady).toHaveBeenCalledWith({ token: 't' }, 'snap-1', { timeoutMs: 1000 })
  })
})

describe('lifetime contract', () => {
  const base = () => ({
    create: vi.fn().mockResolvedValue({ sandbox: { id: 'v1' }, sandboxId: 'p-1' }),
    getById: vi.fn().mockResolvedValue(null),
    list: vi.fn().mockResolvedValue([]),
    destroy: vi.fn().mockResolvedValue(undefined),
    runCommand: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0, durationMs: 1 } as CommandResult),
    getInfo: vi.fn(),
    getUrl: vi.fn(),
    getInstance: (native: any) => native,
  })
  const capped = (extra: Record<string, unknown> = {}) => {
    const sandbox = { ...base(), lifetime: { defaultMs: 300000, maxMs: 3600000 } as const, ...extra }
    return { sandbox, provider: defineProvider({ name: 'capped', methods: { sandbox } })({}) }
  }
  const refusal = async (promise: Promise<unknown>) => {
    try { await promise } catch (error) { return error as { name: string; code: string } }
    throw new Error('expected a refusal')
  }

  it('exposes the declared command limit and rejects an ambiguous one', () => {
    const { provider } = capped({ commandLimit: { maxMs: 600000, defaultMs: 60000 } })
    expect(provider.sandbox.commandLimit).toEqual({ maxMs: 600000, defaultMs: 60000 })
    expect(capped().provider.sandbox.commandLimit).toBeUndefined()
    expect(() => capped({ commandLimit: { maxMs: 1, unbounded: true } }).provider.sandbox).toThrow(/exactly one/)
  })

  it('exposes overlapping commands, OCI images and a Docker daemon only when declared', () => {
    const docker = { createOptions: { dockerSockPath: '/var/run/docker.sock' } }
    const declared = capped({ concurrentCommands: true, ociImages: true, docker }).provider.sandbox
    expect([declared.concurrentCommands, declared.ociImages, declared.docker]).toEqual([true, true, docker])
    const silent = capped().provider.sandbox
    expect([silent.concurrentCommands, silent.ociImages, silent.docker]).toEqual([undefined, undefined, undefined])
  })

  it('passes a timeout above maxMs to the provider and refuses only a non-positive one', async () => {
    const { sandbox, provider } = capped()
    expect(await refusal(provider.sandbox.create({ timeout: 0 }))).toMatchObject({ name: 'InstanceLifetimeError', code: 'invalid' })
    expect(await refusal(provider.sandbox.create({ timeout: Number.NaN }))).toMatchObject({ code: 'invalid' })
    expect(sandbox.create).not.toHaveBeenCalled()
    await provider.sandbox.create({ timeout: 3600001 })
    expect(sandbox.create).toHaveBeenCalledWith({}, { timeout: 3600001 })
  })

  it('consumes minLifetimeMs: fills an omitted timeout, refuses a provider that cannot fit', async () => {
    const { sandbox, provider } = capped()
    await provider.sandbox.create({ minLifetimeMs: 1800000 })
    expect(sandbox.create).toHaveBeenLastCalledWith({}, { timeout: 1800000 })
    await provider.sandbox.create({ minLifetimeMs: 600000, timeout: 1200000 })
    expect(sandbox.create).toHaveBeenLastCalledWith({}, { timeout: 1200000 })
    expect(await refusal(provider.sandbox.create({ minLifetimeMs: 72 * 3600000 }))).toMatchObject({ code: 'insufficient' })
    expect(await refusal(provider.sandbox.create({ minLifetimeMs: 600000, timeout: 60000 }))).toMatchObject({ code: 'invalid' })

    const forever = { ...base(), lifetime: { unbounded: true } as const }
    await defineProvider({ name: 'forever', methods: { sandbox: forever } })({}).sandbox.create({ minLifetimeMs: 72 * 3600000 })
    expect(forever.create).toHaveBeenCalledWith({}, { timeout: 72 * 3600000 })

    const unknown = base()
    const undeclared = defineProvider({ name: 'unknown', methods: { sandbox: unknown } })({})
    expect(await refusal(undeclared.sandbox.create({ minLifetimeMs: 60000 }))).toMatchObject({ code: 'unknown' })
    expect(unknown.create).not.toHaveBeenCalled()
  })

  it('checks minLifetimeMs against maxMs when plans differ, and passes any timeout through', async () => {
    const planned = { ...base(), lifetime: { maxMs: 3600000, maxMsByPlan: { hobby: 3600000, pro: 86400000 } } as const }
    const provider = defineProvider({ name: 'planned', methods: { sandbox: planned } })({})
    expect(await refusal(provider.sandbox.create({ minLifetimeMs: 2 * 3600000 }))).toMatchObject({ code: 'insufficient' })
    await provider.sandbox.create({ minLifetimeMs: 3600000 })
    expect(planned.create).toHaveBeenLastCalledWith({}, { timeout: 3600000 })
    await provider.sandbox.create({ timeout: 86400000 })
    expect(planned.create).toHaveBeenLastCalledWith({}, { timeout: 86400000 })
    await provider.sandbox.create({ timeout: 86400001 })
    expect(planned.create).toHaveBeenLastCalledWith({}, { timeout: 86400001 })
  })

  it('passes timeout and minLifetimeMs through to a routed provider', async () => {
    const routed = { ...base(), lifetime: { routed: true } as const }
    const provider = defineProvider({ name: 'router', methods: { sandbox: routed } })({})
    expect(provider.sandbox.lifetime).toEqual({ routed: true, extendable: false })
    await provider.sandbox.create({ minLifetimeMs: 72 * 3600000 })
    expect(routed.create).toHaveBeenCalledWith({}, { minLifetimeMs: 72 * 3600000 })
  })

  it('refuses only a non-positive extendLifetime and passes a long one to the adapter', async () => {
    const extendLifetime = vi.fn().mockResolvedValue(undefined)
    const { provider } = capped({ extendLifetime, getExpiresAt: vi.fn().mockResolvedValue(null) })
    const instance = await provider.sandbox.create()
    expect(await refusal(instance.extendLifetime!(-1))).toMatchObject({ code: 'invalid' })
    expect(extendLifetime).not.toHaveBeenCalled()
    await instance.extendLifetime!(3600001)
    expect(extendLifetime).toHaveBeenCalledWith({ id: 'v1' }, 3600001)
  })
})
