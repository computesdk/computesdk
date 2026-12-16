import { promises as fs } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import { join as joinPath, posix } from 'node:path';
import {
  ApiClientInMemoryContextProvider,
  ApiClient,
} from '@northflank/js-client';
import { defineProvider, TIMEOUT_EXIT_CODE, resolveVolumeRef, escapeShellArg, isUnifiedVolumeMounts, withVolumeSettle } from '@computesdk/provider';
import type {
  CommandResult,
  InstanceInfo,
  CreateInstanceOptions,
  RunCommandOptions,
  DeclaredLifetime,
  PauseCapabilities,
} from '@computesdk/provider';
import {
  PROVIDER,
  DEFAULT_DEPLOYMENT_PLAN,
  DEFAULT_KEEP_ALIVE_COMMAND,
  DEFAULT_READY_TIMEOUT_MS,
  type Runtime,
  type NorthflankProtocol,
  type NorthflankPort,
  type NorthflankPortInput,
  type NorthflankConfig,
  type NorthflankInternalDeployment,
  generateServiceName,
  imageForRuntime,
  is404,
  isAuthError,
  isPermanentClientError,
  isValidEnvKey,
  mapStatus,
  normalizePort,
  parseRuntime,
  prefix,
  projectParams,
  serviceParams,
  withExecRetry,
} from './utils';

export type { NorthflankConfig };

interface NorthflankSandboxHandle {
  serviceId: string;
  serviceName: string;
  runtime: Runtime;
  createdAt: Date;
  /** Budget for the first exec to retry while the container starts (not a lifetime). */
  readyTimeoutMs: number;
  config: NorthflankConfig;
  api: ApiClient;
  instanceName?: string;
  /**
   * Whether the container has accepted at least one exec call. The first
   * exec retries until the pod is ready; once it succeeds this flips to
   * true and subsequent exec/fileCopy calls run directly with no retry.
   */
  ready: boolean;
}

async function execWithReadiness<T>(
  handle: NorthflankSandboxHandle,
  attempt: () => Promise<T>,
): Promise<T> {
  if (handle.ready) return attempt();
  const result = await withExecRetry(attempt, {
    serviceId: handle.serviceId,
    timeoutMs: handle.readyTimeoutMs,
  });
  handle.ready = true;
  return result;
}

interface NorthflankCreateOptions extends CreateInstanceOptions {
  runtime?: Runtime;
  image?: string;
  ports?: NorthflankPortInput[];
  deploymentPlan?: string;
  internalDeployment?: NorthflankInternalDeployment;
  /** Ephemeral storage per container in MB — overrides config.ephemeralStorageSize */
  ephemeralStorageSize?: number;
}

function readCreateOptions(options?: CreateInstanceOptions): NorthflankCreateOptions {
  return (options ?? {}) as NorthflankCreateOptions;
}

const agentOptions = {
  keepAlive: true,
  keepAliveMsecs: 10_000,
  maxSockets: 1024,
  maxFreeSockets: 512,
  scheduling: 'lifo' as const,
  timeout: 30_000,
};

const _httpsAgent = new https.Agent(agentOptions);
const _httpAgent = new http.Agent(agentOptions);

function buildClient(config: NorthflankConfig): ApiClient {
  const host = config.host ?? 'https://api.northflank.com';
  const agent = new URL(host).protocol === 'http:' ? _httpAgent : _httpsAgent;

  const ctx = new ApiClientInMemoryContextProvider();
  ctx.addContext({
    name: 'computesdk',
    token: config.token,
    host,
  });
  ctx.useContext('computesdk');
  return new ApiClient(ctx, {
    throwErrorOnHttpErrorCode: true,
    agent,
  });
}

async function execArgv(
  handle: NorthflankSandboxHandle,
  argv: string[],
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const { commandResult, stdOut, stdErr } = await execWithReadiness(handle, () =>
    handle.api.exec.execServiceCommand(serviceParams(handle.config, handle.serviceId), {
      command: argv,
      shell: 'none',
      ...(handle.instanceName ? { instanceName: handle.instanceName } : {}),
    }),
  );
  return { stdout: stdOut ?? '', stderr: stdErr ?? '', exitCode: commandResult.exitCode };
}

async function execCommand(
  handle: NorthflankSandboxHandle,
  command: string,
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return execArgv(handle, ['sh', '-c', command]);
}

function withCommandOptions(command: string, options?: RunCommandOptions): string {
  let full = command;
  // Wrap with nohup first so env vars end up OUTSIDE the nohup invocation
  // (`KEY=value nohup cmd …`), which is the correct shell form. Otherwise
  // nohup would try to exec the env-assignment string as the command.
  if (options?.background) {
    full = `nohup ${full} >/tmp/computesdk-bg.log 2>&1 &`;
  }
  if (options?.env && Object.keys(options.env).length > 0) {
    const envPrefix = Object.entries(options.env)
      .map(([k, v]) => {
        if (!isValidEnvKey(k)) {
          throw new Error(`Invalid environment variable name '${k}'.`);
        }
        return `${k}="${escapeShellArg(v)}"`;
      })
      .join(' ');
    full = `${envPrefix} ${full}`;
  }
  if (options?.cwd) {
    full = `cd "${escapeShellArg(options.cwd)}" && ${full}`;
  }
  return full;
}

/** Seconds `timeout(1)` waits after SIGTERM before it SIGKILLs a timed-out command. */
const TIMEOUT_KILL_GRACE_SECONDS = 2;

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Runs a foreground command under `timeout(1)` when the caller set one (the exec API
 * has no deadline of its own). Images without `timeout` run the command unbounded;
 * core's backstop still answers 124.
 */
export function withCommandTimeout(command: string, options?: RunCommandOptions): string {
  if (!options?.timeout || options.background) return command;
  const seconds = Math.max(1, Math.ceil(options.timeout / 1000));
  const inner = `sh -c ${shQuote(command)}`;
  return `if command -v timeout >/dev/null 2>&1; then timeout -k ${TIMEOUT_KILL_GRACE_SECONDS} ${seconds} ${inner}; else ${inner}; fi`;
}

/**
 * Northflank services run until deleted: the service API has no lifetime/TTL field
 * (`@northflank/js-client` `api-client.d.ts`, create service deployment data) and
 * https://northflank.com/docs/v1/application/run/run-an-image-continuously.
 */
export const northflankLifetime: DeclaredLifetime = { unbounded: true };
/** `pause.service` scales the service to zero; `resume.service` starts a fresh container. */
export const northflankPauseCapabilities: PauseCapabilities = { memory: false };

/** northflank.com/pricing deployment plans, by vCPU / GB. */
const NORTHFLANK_SIZE_PLANS: Record<string, string> = {
  xs: 'nf-compute-100-1', sm: 'nf-compute-100-2', md: 'nf-compute-200-4',
  lg: 'nf-compute-400', xl: 'nf-compute-800-16', '2xl': 'nf-compute-1600-32',
};

const createNorthflankProvider = defineProvider<NorthflankSandboxHandle, NorthflankConfig>({
  name: PROVIDER,
  sizes: (_config, profile, options) => {
    if (options?.snapshotId !== undefined || options?.templateId !== undefined) {
      return { status: 'unsupported', reason: 'A Northflank snapshot or template keeps its own plan; drop snapshotId/templateId to create a standard size.' };
    }
    const plan = NORTHFLANK_SIZE_PLANS[profile.sizeClass];
    if (!plan) {
      return { status: 'unsupported', reason: `Northflank's largest listed plan is nf-compute-1600-32 (16 vCPU / 32 GB), below ${profile.sizeClass}.` };
    }
    return { status: 'supported', nativeOptions: { deploymentPlan: plan } };
  },
  methods: {
    instances: {
      create: async (config: NorthflankConfig, options?: CreateInstanceOptions) => {
        const opts = readCreateOptions(options);
        const client = buildClient(config);
        const p = prefix(config);
        const runtime = parseRuntime(opts.runtime ?? config.runtime ?? 'node');
        const internalDeployment = opts.internalDeployment ?? config.internalDeployment;
        const portsInput = opts.ports ?? config.ports;
        const ports = portsInput?.map(normalizePort);
        // No lifetime field on a Northflank service: `timeout` is ignored (the platform enforces it).
        const readyTimeoutMs = config.readyTimeoutMs ?? config.timeout ?? DEFAULT_READY_TIMEOUT_MS;
        const serviceName = generateServiceName(p, opts.name);
        const plan = opts.deploymentPlan ?? config.deploymentPlan ?? DEFAULT_DEPLOYMENT_PLAN;

        const deployment: Record<string, unknown> = {
          instances: 1,
          docker: { configType: 'customCommand', customCommand: DEFAULT_KEEP_ALIVE_COMMAND },
        };
        if (internalDeployment) {
          deployment.internal = {
            id: internalDeployment.id,
            branch: internalDeployment.branch ?? 'main',
            buildSHA: internalDeployment.buildSHA ?? 'latest',
          };
        } else {
          const explicitImage = opts.image ?? config.image;
          const imagePath = explicitImage ?? imageForRuntime(runtime);
          deployment.external = { imagePath };
        }

        const ephemeralStorageSize = opts.ephemeralStorageSize ?? config.ephemeralStorageSize;
        if (ephemeralStorageSize != null) {
          deployment.storage = { ephemeralStorage: { storageSize: ephemeralStorageSize } };
        }

        const data: Parameters<typeof client.create.service.deployment>[0]['data'] = {
          name: serviceName,
          billing: { deploymentPlan: plan },
          deployment: deployment as Parameters<typeof client.create.service.deployment>[0]['data']['deployment'],
          runtimeEnvironment: { ...opts.envs },
        };

        if (ports && ports.length > 0) {
          data.ports = ports.map(port => ({
            name: port.name,
            internalPort: port.internalPort,
            public: port.public ?? true,
            protocol: port.protocol ?? 'HTTP',
          }));
        }

        // Unified mounts → northflank's volumesToAttach (the volume carries
        // its own containerMountPath from volume creation).
        if (isUnifiedVolumeMounts(opts.volumes)) {
          data.createOptions = {
            volumesToAttach: opts.volumes.map((m: any) => {
              const ref = resolveVolumeRef(m.volume);
              return ref.name ?? ref.id!;
            }),
          };
        }

        const created = await client.create.service.deployment({
          parameters: projectParams(config),
          data,
        });
        const serviceId = created.data.id;
        return { instance: {
            serviceId,
            serviceName,
            runtime,
            createdAt: new Date(),
            readyTimeoutMs,
            config,
            api: client,
            instanceName: undefined,
            ready: false,
          }, instanceId: serviceId,
        };
      },

      getById: async (config: NorthflankConfig, sandboxId: string) => {
        const client = buildClient(config);
        const params = serviceParams(config, sandboxId);

        try {
          const serviceRes = await client.get.service({ parameters: params });
          const service = serviceRes.data;
          if (!service.name.startsWith(prefix(config))) {
            throw new Error(`Service ${sandboxId} is not managed by ComputeSDK`);
          }
          return { instance: {
              serviceId: service.id,
              serviceName: service.name,
              runtime: config.runtime ?? 'node',
              createdAt: new Date(service.createdAt),
              readyTimeoutMs: config.readyTimeoutMs ?? config.timeout ?? DEFAULT_READY_TIMEOUT_MS,
              config,
              api: client,
              instanceName: undefined,
              ready: false,
            }, instanceId: service.id,
          };
        } catch (error) {
          if (is404(error)) return null;
          throw error;
        }
      },

      list: async (config: NorthflankConfig) => {
        const client = buildClient(config);
        const p = prefix(config);
        const runtime = config.runtime ?? 'node';
        const results: Array<{ instance: NorthflankSandboxHandle; instanceId: string }> = [];
        let cursor: string | undefined;

        do {
          const res = await client.list.services({
            parameters: projectParams(config),
            ...(cursor ? { options: { cursor } } : {}),
          });
          for (const svc of res.data.services ?? []) {
            if (!svc.name?.startsWith(p)) continue;
            results.push({ instance: {
                serviceId: svc.id,
                serviceName: svc.name,
                runtime,
                createdAt: new Date((svc as { createdAt?: string }).createdAt ?? Date.now()),
                readyTimeoutMs: config.readyTimeoutMs ?? config.timeout ?? DEFAULT_READY_TIMEOUT_MS,
                config,
                api: client,
                instanceName: undefined,
                ready: false,
              }, instanceId: svc.id,
            });
          }
          cursor = res.pagination?.hasNextPage ? res.pagination.cursor : undefined;
        } while (cursor);

        return results;
      },

      destroy: async (config: NorthflankConfig, sandboxId: string) => {
        const client = buildClient(config);
        const params = serviceParams(config, sandboxId);

        try {
          const serviceRes = await client.get.service({ parameters: params });
          if (!serviceRes.data.name.startsWith(prefix(config))) {
            throw new Error(`Service ${sandboxId} is not managed by ComputeSDK`);
          }
          await client.delete.service({ parameters: params });
        } catch (error) {
          if (is404(error)) {
            return;
          }
          throw error;
        }
      },

      runCommand: async (
        sandbox: NorthflankSandboxHandle,
        command: string,
        options?: RunCommandOptions,
      ): Promise<CommandResult> => {
        const start = Date.now();
        try {
          const fullCommand = withCommandTimeout(withCommandOptions(command, options), options);
          const result = await execCommand(sandbox, fullCommand);
          const durationMs = Date.now() - start;
          // timeout(1) exits 124, or 137 when it had to SIGKILL; both are our timeout.
          const timedOut = !!options?.timeout && !options.background
            && (result.exitCode === TIMEOUT_EXIT_CODE || (result.exitCode === 137 && durationMs >= options.timeout));
          return {
            stdout: result.stdout,
            stderr: result.stderr,
            exitCode: timedOut ? TIMEOUT_EXIT_CODE : result.exitCode,
            durationMs,
          };
        } catch (error) {
          // Fatal errors (auth, not-found, malformed request) should propagate
          // so the caller can see them — not be masked as a command failure.
          if (is404(error) || isAuthError(error) || isPermanentClientError(error)) throw error;
          return {
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
            exitCode: 1,
            durationMs: Date.now() - start,
          };
        }
      },

      getInfo: async (sandbox: NorthflankSandboxHandle): Promise<InstanceInfo> => {
        const res = await sandbox.api.get.service({
          parameters: serviceParams(sandbox.config, sandbox.serviceId),
        });
        const service = res.data;

        return {
          id: service.id,
          provider: PROVIDER,
          status: mapStatus(service.status.deployment?.status, service.servicePaused),
          createdAt: new Date(service.createdAt),
          // Northflank services have no lifetime.
          timeout: 0,
          metadata: {
            runtime: sandbox.runtime,
            projectId: sandbox.config.projectId,
            serviceName: service.name,
            deploymentStatus: service.status.deployment?.status,
            paused: service.servicePaused,
          },
        };
      },

      getUrl: async (
        sandbox: NorthflankSandboxHandle,
        options: { port: number; protocol?: string },
      ): Promise<string> => {
        const portParams = serviceParams(sandbox.config, sandbox.serviceId);
        const proto = options.protocol ?? 'https';

        const ports = await sandbox.api.get.service.ports({ parameters: portParams });
        const existing = ports.data.ports?.find(port => port.internalPort === options.port);
        if (existing?.dns) return `${proto}://${existing.dns}`;

        const current = (ports.data.ports ?? []).map(port => ({
          id: port.id,
          name: port.name,
          internalPort: port.internalPort,
          public: port.public,
          protocol: port.protocol,
          domains: port.domains?.map(d => d.name) ?? [],
        }));

        const existingForPatch = current.find(port => port.internalPort === options.port);
        if (existingForPatch && (existingForPatch.protocol === 'TCP' || existingForPatch.protocol === 'UDP')) {
          throw new Error(
            `Cannot expose ${existingForPatch.protocol} port ${options.port} as a public URL — only HTTP and HTTP/2 ports support public DNS`,
          );
        }
        const updated = existingForPatch
          ? current.map(port =>
              port.internalPort === options.port ? { ...port, public: true } : port,
            )
          : [
              ...current,
              {
                name: `p${options.port}`,
                internalPort: options.port,
                public: true,
                protocol: 'HTTP' as NorthflankProtocol,
              },
            ];

        await sandbox.api.update.service.ports({
          parameters: portParams,
          data: { ports: updated },
        });

        const maxAttempts = 10;
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          const refreshed = await sandbox.api.get.service.ports({ parameters: portParams });
          const port = refreshed.data.ports?.find(p => p.internalPort === options.port);
          if (port?.dns) return `${proto}://${port.dns}`;
          if (attempt < maxAttempts - 1) {
            await new Promise(r => setTimeout(r, 2000));
          }
        }
        throw new Error(`No public DNS found for port ${options.port} after ${maxAttempts} attempts`);
      },

      getInstance: (sandbox: NorthflankSandboxHandle) => sandbox,

      lifetime: northflankLifetime,

      pause: async (sandbox: NorthflankSandboxHandle) => {
        await sandbox.api.pause.service({ parameters: serviceParams(sandbox.config, sandbox.serviceId) });
      },
      resume: async (sandbox: NorthflankSandboxHandle) => {
        await sandbox.api.resume.service({
          parameters: serviceParams(sandbox.config, sandbox.serviceId),
          data: { instances: 1 },
        });
        // A resumed service gets a new container; the next exec waits for it again.
        sandbox.ready = false;
        sandbox.instanceName = undefined;
      },
      pauseCapabilities: northflankPauseCapabilities,

      filesystem: {
        readFile: async (sandbox: NorthflankSandboxHandle, path: string) => {
          const tmpDir = await fs.mkdtemp(joinPath(tmpdir(), 'cs-nf-'));
          try {
            await execWithReadiness(sandbox, () =>
              sandbox.api.fileCopy.downloadServiceFiles(
                serviceParams(sandbox.config, sandbox.serviceId),
                {
                  remotePath: path,
                  localPath: tmpDir,
                  ...(sandbox.instanceName ? { instanceName: sandbox.instanceName } : {}),
                },
              ),
            );
            const local = joinPath(tmpDir, posix.basename(path));
            return await fs.readFile(local, 'utf8');
          } catch (error) {
            throw new Error(`File not found or cannot be read: ${path} (${error instanceof Error ? error.message : String(error)})`);
          } finally {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
          }
        },

        writeFile: async (sandbox: NorthflankSandboxHandle, path: string, content: string) => {
          const parent = posix.dirname(path);
          if (parent && parent !== '/' && parent !== '.') {
            const mk = await execArgv(sandbox, ['mkdir', '-p', '--', parent]);
            if (mk.exitCode !== 0) {
              throw new Error(`Failed to write file: ${path} (mkdir parent failed: ${mk.stderr.trim()})`);
            }
          }
          const tmpDir = await fs.mkdtemp(joinPath(tmpdir(), 'cs-nf-'));
          const tmpFile = joinPath(tmpDir, posix.basename(path));
          try {
            await fs.writeFile(tmpFile, content, 'utf8');
            await execWithReadiness(sandbox, () =>
              sandbox.api.fileCopy.uploadServiceFiles(
                serviceParams(sandbox.config, sandbox.serviceId),
                {
                  localPath: tmpFile,
                  remotePath: path,
                  ...(sandbox.instanceName ? { instanceName: sandbox.instanceName } : {}),
                },
              ),
            );
          } catch (error) {
            throw new Error(`Failed to write file: ${path} (${error instanceof Error ? error.message : String(error)})`);
          } finally {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
          }
        },

        mkdir: async (sandbox: NorthflankSandboxHandle, path: string) => {
          const r = await execArgv(sandbox, ['mkdir', '-p', '--', path]);
          if (r.exitCode !== 0) throw new Error(`Failed to create directory: ${path}`);
        },

        readdir: async (sandbox: NorthflankSandboxHandle, path: string) => {
          const r = await execArgv(sandbox, ['ls', '-1Ap', '--', path]);
          if (r.exitCode !== 0) throw new Error(`Directory not found: ${path}`);

          return r.stdout
            .split('\n')
            .map(line => line.trim())
            .filter(Boolean)
            .map(entry => {
              const isDir = entry.endsWith('/');
              const name = isDir ? entry.slice(0, -1) : entry;
              return {
                name,
                type: (isDir ? 'directory' : 'file') as 'directory' | 'file',
                size: 0,
                modified: new Date(),
              };
            });
        },

        exists: async (sandbox: NorthflankSandboxHandle, path: string) => {
          try {
            return (await execArgv(sandbox, ['test', '-e', path])).exitCode === 0;
          } catch {
            return false;
          }
        },

        remove: async (sandbox: NorthflankSandboxHandle, path: string) => {
          const r = await execArgv(sandbox, ['rm', '-rf', '--', path]);
          if (r.exitCode !== 0) throw new Error(`Failed to remove: ${path}`);
        },
      },
    },

    // Northflank volumes carry their own containerMountPath at create time;
    // sandbox mounts attach by name via createOptions.volumesToAttach.
    volume: {
      create: async (config: NorthflankConfig, options) => {
        const client = buildClient(config);
        await client.create.volume({
          parameters: projectParams(config),
          data: {
            name: options.name,
            mounts: [{ containerMountPath: options.mountPath ?? '/volume' }],
            spec: {
              accessMode: 'ReadWriteMany',
              storageClassName: 'nf-multi-rw',
              storageSize: options.sizeBytes ? Math.ceil(options.sizeBytes / (1024 * 1024)) : 10240,
            },
          },
        } as never);
        return { name: options.name };
      },
      get: async (config: NorthflankConfig, name: string) => {
        const client = buildClient(config);
        try {
          const res = await (client as any).get.volume({ parameters: { ...projectParams(config), volumeId: name } });
          return res?.data ? { name, native: res.data } : null;
        } catch { return null; }
      },
      delete: async (config: NorthflankConfig, name: string) => {
        const client = buildClient(config);
        await withVolumeSettle(() => (client as any).delete.volume({ parameters: { ...projectParams(config), volumeId: name } }));
      },
    }
  },
});

export const northflank = (config: NorthflankConfig) => createNorthflankProvider(config);

export type { NorthflankSandboxHandle };
