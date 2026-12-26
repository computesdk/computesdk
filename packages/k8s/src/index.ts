import { PassThrough } from 'stream';
import {
  KubeConfig,
  CoreV1Api,
  Exec,
  type V1Pod,
} from '@kubernetes/client-node';
import { defineProvider, escapeShellArg, lifetimeSeconds } from '@computesdk/provider';
import type {
  CommandResult,
  InstanceInfo,
  CreateInstanceOptions,
  DeclaredCommandLimit,
  RunCommandOptions,
} from '@computesdk/provider';

const PROVIDER = 'k8s' as const;
/** How long `create` waits for the pod to reach Running when `readyTimeout` isn't set. */
export const DEFAULT_READY_TIMEOUT_MS = 120_000;
/**
 * Self-hosted: execInPod runs a command over the @kubernetes/client-node `Exec` websocket and
 * waits for its status with no timer, and runCommand ignores `timeout`.
 */
const K8S_COMMAND_LIMIT: DeclaredCommandLimit = { unbounded: true };
const LABEL_MANAGED = 'computesdk.io/managed';
const LABEL_RUNTIME = 'computesdk.io/runtime';
const LABEL_SID = 'computesdk.io/sandbox-id';
type Runtime = 'node' | 'python';

export interface K8sConfig {
  kubeConfigPath?: string;
  kubeConfigRaw?: string;
  context?: string;
  namespace?: string;
  image?: string;
  runtime?: Runtime;
  /**
   * Pod lifetime in ms when a create sets no `timeout`, applied as the pod's
   * `activeDeadlineSeconds`. Unset: the pod runs until it is deleted.
   */
  timeout?: number;
  /** How long `create` waits for the pod to reach Running, in ms. Defaults to {@link DEFAULT_READY_TIMEOUT_MS}. */
  readyTimeout?: number;
  podNamePrefix?: string;
  urlTemplate?: string;
}

interface K8sSandboxHandle {
  podName: string;
  namespace: string;
  runtime: Runtime;
  createdAt: Date;
  /** The pod's `activeDeadlineSeconds` in ms; 0 when it has none (runs until deleted). */
  timeout: number;
  kubeConfigPath?: string;
  context?: string;
  urlTemplate?: string;
}

const rawKubeConfigBySandboxId = new Map<string, string>();

type KubeConfigSource =
  | { type: 'raw'; value: string }
  | { type: 'env'; value: string }
  | { type: 'path'; value: string }
  | { type: 'default' };

export function resolveKubeConfigSource(config: K8sConfig, env: NodeJS.ProcessEnv = process.env): KubeConfigSource {
  if (config.kubeConfigRaw) {
    return { type: 'raw', value: config.kubeConfigRaw };
  }

  if (env.KUBECONFIG_B64) {
    return { type: 'env', value: Buffer.from(env.KUBECONFIG_B64, 'base64').toString('utf8') };
  }

  if (config.kubeConfigPath) {
    return { type: 'path', value: config.kubeConfigPath };
  }

  return { type: 'default' };
}

function loadKubeConfig(config: K8sConfig): KubeConfig {
  const kc = new KubeConfig();

  const source = resolveKubeConfigSource(config);
  if (source.type === 'raw' || source.type === 'env') {
    kc.loadFromString(source.value);
  } else if (source.type === 'path') {
    kc.loadFromFile(source.value);
  } else {
    kc.loadFromDefault();
  }

  if (config.context) kc.setCurrentContext(config.context);
  return kc;
}

function getNamespace(config: K8sConfig, options?: CreateInstanceOptions): string {
  return options?.namespace || config.namespace || 'default';
}

function parseRuntime(runtime: unknown): Runtime {
  if (runtime === 'node' || runtime === 'python') return runtime;
  throw new Error(`Unsupported runtime '${String(runtime)}' for k8s provider. Supported runtimes: node, python.`);
}

function isValidEnvKey(key: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key);
}

function imageForRuntime(runtime: Runtime, configured?: string): string {
  if (configured) return configured;
  return runtime === 'python' ? 'python:3.11-slim' : 'node:20-alpine';
}

/**
 * The image a create boots. A create-time `image` overrides the provider's
 * configured `image`, which in turn overrides the runtime default — the same
 * precedence other providers give the shared `CreateInstanceOptions.image`.
 */
export function imageForCreate(
  runtime: Runtime,
  options?: Pick<CreateInstanceOptions, 'image'>,
  configured?: string,
): string {
  const requested = typeof options?.image === 'string' ? options.image.trim() : '';
  return requested || imageForRuntime(runtime, configured);
}

function serviceNameForPod(podName: string): string {
  return `${podName}-svc`;
}

function getPodName(handle: K8sSandboxHandle): string {
  return handle.podName.includes('/') ? handle.podName.split('/', 2)[1] : handle.podName;
}

function isNotFound(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const err = error as { statusCode?: number; code?: number };
  return err.statusCode === 404 || err.code === 404;
}

async function waitForPodRunning(core: CoreV1Api, namespace: string, podName: string, timeoutMs: number) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const pod = await core.readNamespacedPod({ name: podName, namespace });
    const phase = pod.status?.phase;
    if (phase === 'Running') return;
    if (phase === 'Failed' || phase === 'Unknown') {
      throw new Error(`Pod ${namespace}/${podName} entered ${phase} state`);
    }
    await new Promise(r => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for pod ${namespace}/${podName} to become Running`);
}

interface ExecInPodOptions {
  timeout?: number;
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
}

async function execInPod(
  kc: KubeConfig,
  namespace: string,
  podName: string,
  command: string,
  options: ExecInPodOptions = {},
): Promise<{ stdout: string; stderr: string; timedOut?: boolean }> {
  const exec = new Exec(kc);
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';

  stdout.on('data', chunk => {
    const text = chunk.toString('utf8');
    out += text;
    options.onStdout?.(text);
  });
  stderr.on('data', chunk => {
    const text = chunk.toString('utf8');
    err += text;
    options.onStderr?.(text);
  });

  let socket: { close?: () => void } | undefined;
  let expired = false;

  const completion = new Promise<void>((resolve, reject) => {
    const pending = exec.exec(
      namespace,
      podName,
      'sandbox',
      ['/bin/sh', '-c', command],
      stdout,
      stderr,
      null,
      false,
      () => resolve(),
    );
    pending.then((ws) => {
      socket = ws;
      if (expired) ws.close?.();
    }, () => undefined);
    pending.catch(reject);
  });

  if (options.timeout && options.timeout > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => {
        expired = true;
        // Closing the exec socket ends the session; the in-pod process may
        // outlive it, but the caller stops waiting here.
        socket?.close?.();
        resolve('timeout');
      }, options.timeout);
    });
    const result = await Promise.race([completion.then(() => 'done' as const), deadline]);
    clearTimeout(timer);
    if (result === 'timeout') {
      return { stdout: out, stderr: err, timedOut: true };
    }
  } else {
    await completion;
  }

  await new Promise(r => setTimeout(r, 25));

  return { stdout: out, stderr: err };
}

function loadKubeConfigFromHandle(sandbox: K8sSandboxHandle): KubeConfig {
  const sandboxId = sandbox.podName;
  return loadKubeConfig({
    kubeConfigPath: sandbox.kubeConfigPath,
    kubeConfigRaw: rawKubeConfigBySandboxId.get(sandboxId),
    context: sandbox.context,
  });
}

function shQuoteSingle(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function withCommandOptions(command: string, options?: RunCommandOptions): string {
  let full = command;
  // Env assignments must prefix the command itself, not the `cd` that
  // precedes it, or they would only apply to `cd`.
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
  if (options?.background) {
    full = `nohup /bin/sh -c ${shQuoteSingle(full)} >/tmp/computesdk-bg.log 2>&1 &`;
  }
  return full;
}

function parseExitCode(stdout: string, stderr: string): { stdout: string; stderr: string; exitCode: number } {
  const marker = '__COMPUTESDK_EXIT_CODE__=';
  const parse = (text: string) => {
    const idx = text.lastIndexOf(marker);
    if (idx < 0) return null;
    const before = text.slice(0, idx).replace(/\n$/, '');
    const token = text.slice(idx + marker.length).trim().split(/\s+/)[0] || '1';
    const parsed = Number.parseInt(token, 10);
    return { before, code: Number.isNaN(parsed) ? 1 : parsed };
  };

  const outParsed = parse(stdout);
  if (outParsed) {
    return { stdout: outParsed.before, stderr, exitCode: outParsed.code };
  }

  const errParsed = parse(stderr);
  if (errParsed) {
    return { stdout, stderr: errParsed.before, exitCode: errParsed.code };
  }

  return { stdout, stderr, exitCode: stderr.trim().length > 0 ? 1 : 0 };
}

/** The pod's `activeDeadlineSeconds` in ms, 0 when it has none. */
function deadlineMsOf(pod: V1Pod): number {
  const seconds = pod.spec?.activeDeadlineSeconds;
  return typeof seconds === 'number' && seconds > 0 ? seconds * 1000 : 0;
}

const createK8sProvider = defineProvider<K8sSandboxHandle, K8sConfig>({
  name: PROVIDER,
  methods: {
    instances: {
      // Kubernetes never ends a pod on its own: the pod runs a keep-alive loop and
      // lives until it is deleted, unless it sets `activeDeadlineSeconds` ("Optional
      // duration in seconds the pod may be active ... before the system will actively
      // try to mark it failed and kill associated containers", V1PodSpec,
      // @kubernetes/client-node dist/gen/models/V1PodSpec.d.ts:32). A create's
      // `timeout` becomes that deadline; without one the pod has none. The field can't
      // be raised on a running pod (only set or lowered), so there's no extendLifetime.
      lifetime: { unbounded: true },
      commandLimit: K8S_COMMAND_LIMIT,
      create: async (config: K8sConfig, options?: CreateInstanceOptions) => {
        const namespace = getNamespace(config, options);
        const runtime = parseRuntime(options?.runtime || config.runtime || 'node');
        const timeout = options?.timeout ?? config.timeout;
        const readyTimeout = config.readyTimeout ?? DEFAULT_READY_TIMEOUT_MS;
        const podNamePrefix = config.podNamePrefix || 'computesdk-sbx';

        const kc = loadKubeConfig(config);
        const core = kc.makeApiClient(CoreV1Api);

        const podName = `${podNamePrefix}-${Math.random().toString(36).slice(2, 10)}`;
        const image = imageForCreate(runtime, options, config.image);

        const labels: Record<string, string> = {
          [LABEL_MANAGED]: 'true',
          [LABEL_RUNTIME]: runtime,
          [LABEL_SID]: podName,
        };

        const annotations = Object.fromEntries(
          Object.entries(options?.metadata || {}).map(([key, value]) => [
            `computesdk.io/meta-${key}`,
            typeof value === 'string' ? value : JSON.stringify(value),
          ]),
        );

        const pod: V1Pod = {
          metadata: {
            name: podName,
            namespace,
            labels,
            annotations,
          },
          spec: {
            restartPolicy: 'Never',
            terminationGracePeriodSeconds: 5,
            ...(timeout !== undefined && timeout > 0 ? { activeDeadlineSeconds: lifetimeSeconds(timeout) } : {}),
            containers: [
              {
                name: 'sandbox',
                image,
                command: ['/bin/sh', '-c', 'while true; do sleep 3600; done'],
                env: Object.entries(options?.envs || {}).map(([name, value]) => ({ name, value: String(value) })),
                resources: {
                  requests: { cpu: '250m', memory: '256Mi' },
                  limits: { cpu: '1', memory: '1Gi' },
                },
              },
            ],
          },
        };

        await core.createNamespacedPod({ namespace, body: pod });
        await waitForPodRunning(core, namespace, podName, readyTimeout);
        if (config.kubeConfigRaw) {
          rawKubeConfigBySandboxId.set(`${namespace}/${podName}`, config.kubeConfigRaw);
        }

        return { instance: {
            podName: `${namespace}/${podName}`,
            namespace,
            runtime,
            createdAt: new Date(),
            timeout: timeout !== undefined && timeout > 0 ? lifetimeSeconds(timeout) * 1000 : 0,
            kubeConfigPath: config.kubeConfigPath,
            context: config.context,
            urlTemplate: config.urlTemplate,
          }, instanceId: `${namespace}/${podName}`,
        };
      },

      getById: async (config: K8sConfig, sandboxId: string) => {
        const kc = loadKubeConfig(config);
        const core = kc.makeApiClient(CoreV1Api);
        const [namespace, name] = sandboxId.includes('/')
          ? sandboxId.split('/', 2)
          : [config.namespace || 'default', sandboxId];

        try {
          const pod = await core.readNamespacedPod({ name, namespace });
          const runtime = parseRuntime(pod.metadata?.labels?.[LABEL_RUNTIME] || config.runtime || 'node');
          if (config.kubeConfigRaw) {
            rawKubeConfigBySandboxId.set(`${namespace}/${name}`, config.kubeConfigRaw);
          }
          return { instance: {
              podName: `${namespace}/${name}`,
              namespace,
              runtime,
              createdAt: pod.metadata?.creationTimestamp || new Date(),
              timeout: deadlineMsOf(pod),
              kubeConfigPath: config.kubeConfigPath,
              context: config.context,
              urlTemplate: config.urlTemplate,
            }, instanceId: `${namespace}/${name}`,
          };
        } catch (error) {
          if (isNotFound(error)) return null;
          throw new Error(`Failed to fetch Kubernetes sandbox ${namespace}/${name}: ${error instanceof Error ? error.message : String(error)}`);
        }
      },

      list: async (config: K8sConfig) => {
        const kc = loadKubeConfig(config);
        const core = kc.makeApiClient(CoreV1Api);
        const namespace = config.namespace || 'default';

        const pods = await core.listNamespacedPod({ namespace, labelSelector: `${LABEL_MANAGED}=true` });
        return (pods.items || []).map(pod => {
          const podName = pod.metadata?.name || '';
          const runtime = parseRuntime(pod.metadata?.labels?.[LABEL_RUNTIME] || config.runtime || 'node');
          if (config.kubeConfigRaw) {
            rawKubeConfigBySandboxId.set(`${namespace}/${podName}`, config.kubeConfigRaw);
          }
          return { instance: {
              podName: `${namespace}/${podName}`,
              namespace,
              runtime,
              createdAt: pod.metadata?.creationTimestamp || new Date(),
              timeout: deadlineMsOf(pod),
              kubeConfigPath: config.kubeConfigPath,
              context: config.context,
              urlTemplate: config.urlTemplate,
            }, instanceId: `${namespace}/${podName}`,
          };
        }).filter(item => item.instanceId);
      },

      destroy: async (config: K8sConfig, sandboxId: string) => {
        const kc = loadKubeConfig(config);
        const core = kc.makeApiClient(CoreV1Api);
        const [namespace, name] = sandboxId.includes('/')
          ? sandboxId.split('/', 2)
          : [config.namespace || 'default', sandboxId];

        await core.deleteNamespacedPod({ namespace, name }).catch(error => {
          if (!isNotFound(error)) throw error;
        });

        await core.deleteNamespacedService({ namespace, name: serviceNameForPod(name) }).catch(error => {
          if (!isNotFound(error)) throw error;
        });

        rawKubeConfigBySandboxId.delete(`${namespace}/${name}`);
      },

      runCommand: async (sandbox: K8sSandboxHandle, command: string, options?: RunCommandOptions): Promise<CommandResult> => {
        const start = Date.now();
        const fullCommand = withCommandOptions(command, options);
        const wrappedCommand = `(${fullCommand}); __ec=$?; printf '\n__COMPUTESDK_EXIT_CODE__=%s\n' "$__ec"`;

        const kc = loadKubeConfigFromHandle(sandbox);
        const result = await execInPod(kc, sandbox.namespace, getPodName(sandbox), wrappedCommand, {
          timeout: options?.timeout,
          onStdout: options?.onStdout,
          onStderr: options?.onStderr,
        });
        if (result.timedOut) {
          const message = `Command timed out after ${options!.timeout}ms`;
          return {
            stdout: result.stdout,
            stderr: result.stderr ? `${result.stderr}\n${message}` : message,
            exitCode: 124,
            durationMs: Date.now() - start,
          };
        }
        const parsed = parseExitCode(result.stdout, result.stderr);

        return {
          stdout: parsed.stdout,
          stderr: parsed.stderr,
          exitCode: parsed.exitCode,
          durationMs: Date.now() - start,
        };
      },

      getInfo: async (sandbox: K8sSandboxHandle): Promise<InstanceInfo> => {
        const kc = loadKubeConfigFromHandle(sandbox);
        const core = kc.makeApiClient(CoreV1Api);
        const pod = await core.readNamespacedPod({ namespace: sandbox.namespace, name: getPodName(sandbox) });
        const phase = pod.status?.phase || 'Unknown';

        return {
          id: sandbox.podName,
          provider: PROVIDER,
          status: phase === 'Running' ? 'running' : phase === 'Succeeded' ? 'stopped' : 'error',
          createdAt: pod.metadata?.creationTimestamp || sandbox.createdAt,
          timeout: deadlineMsOf(pod) || sandbox.timeout,
          metadata: {
            runtime: sandbox.runtime,
            namespace: sandbox.namespace,
            podIP: pod.status?.podIP,
            nodeName: pod.spec?.nodeName,
            phase,
          },
        };
      },

      getUrl: async (sandbox: K8sSandboxHandle, options: { port: number; protocol?: string }): Promise<string> => {
        if (!sandbox.urlTemplate) {
          return `${options.protocol || 'http'}://k8s-sandbox-url-not-configured.invalid:${options.port}`;
        }

        const protocol = options.protocol || 'http';
        const serviceName = serviceNameForPod(getPodName(sandbox));
        return sandbox.urlTemplate
          .replace('{protocol}', protocol)
          .replace('{service}', serviceName)
          .replace('{namespace}', sandbox.namespace)
          .replace('{port}', String(options.port));
      },
    },
  },
});

export const k8s = (config: K8sConfig = {}) => createK8sProvider(config);
