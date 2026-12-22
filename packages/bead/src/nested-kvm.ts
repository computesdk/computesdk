import { ApiClient, ConnectionConfig, SandboxNotFoundError, type SandboxOpts } from '@beadrun/sdk/sandbox';
import type { CreateInstanceOptions } from '@computesdk/provider';
import { sandboxFor, type E2BSandbox } from './sandbox';

type Config = { timeout?: number; nestedKvm?: boolean };
type Receipt = { sandboxID?: unknown; domain?: unknown; envdVersion?: unknown; envdAccessToken?: unknown; trafficAccessToken?: unknown; nestedKvm?: unknown };
type ApiOptions = Pick<SandboxOpts, 'apiKey' | 'domain' | 'apiUrl' | 'debug' | 'requestTimeoutMs' | 'retries' | 'signal'>;

function supportedEnvd(version: string): boolean {
  const match = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:\.(\d+))?(-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i.exec(version);
  if (!match) return false;
  const [, major, minor = '0', patch = '0', revision = '0', prerelease] = match;
  return Number(major) > 0 || Number(minor) > 1 ||
    (Number(minor) === 1 && (!prerelease || Number(patch) > 0 || Number(revision) > 0));
}

const isUuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);

function key(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[a-z0-9-]{1,255}$/.test(value)) throw new Error('nestedKvm create refused: idempotencyKey must contain 1-255 lowercase letters, digits, or hyphens');
}

async function cleanup(id: string, connection: ApiOptions): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const Sandbox = sandboxFor(connection.domain);
    await Sandbox.kill(id, { ...connection, signal: controller.signal });
    try { await Sandbox.getInfo(id, { ...connection, signal: controller.signal }); return false; }
    catch (error) { return error instanceof SandboxNotFoundError || (error as { statusCode?: unknown }).statusCode === 404; }
  }
  catch { return false; }
  finally { clearTimeout(timer); }
}

function sandbox(receipt: Receipt, connection: ApiOptions): E2BSandbox {
  if (!isUuid(receipt.sandboxID) || typeof receipt.domain !== 'string' || receipt.domain.trim() === '' || typeof receipt.envdVersion !== 'string' || !supportedEnvd(receipt.envdVersion) || typeof receipt.envdAccessToken !== 'string' || receipt.envdAccessToken === '' || typeof receipt.trafficAccessToken !== 'string' || receipt.trafficAccessToken === '') throw new Error('nestedKvm create failed: response omitted required sandbox access fields');
  const Sandbox = sandboxFor(connection.domain);
  return new Sandbox({ ...connection, sandboxId: receipt.sandboxID, sandboxDomain: receipt.domain, envdVersion: receipt.envdVersion, envdAccessToken: receipt.envdAccessToken, trafficAccessToken: receipt.trafficAccessToken });
}

export async function createNestedKvmSandbox(config: Config, options: CreateInstanceOptions, baseConnection: ApiOptions, templateOrSnapshot?: string): Promise<E2BSandbox> {
  const nestedKvm = config.nestedKvm;
  if (typeof nestedKvm !== 'boolean') throw new Error('nestedKvm create refused: nestedKvm must be a boolean');
  for (const name of ['iam', 'mcp', 'network', 'egress', 'volumeMounts', 'volumes', 'lifecycle']) if (options[name] !== undefined) throw new Error(`nestedKvm create refused: ${name} is unsupported with nestedKvm`);
  const callerKey = options.idempotencyKey !== undefined;
  const idempotencyKey = callerKey ? options.idempotencyKey : crypto.randomUUID();
  key(idempotencyKey);
  const timeout = options.timeout ?? config.timeout ?? 300_000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error('nestedKvm create refused: timeout must be finite and positive');
  const connection = { ...baseConnection, requestTimeoutMs: options.requestTimeoutMs, retries: options.retries, signal: options.signal };
  const sdk = new ConnectionConfig(connection);
  let response;
  try {
    response = await new ApiClient(sdk).api.POST('/v2/sandboxes', {
      body: { templateID: templateOrSnapshot || options.template || 'base', metadata: options.metadata, envVars: options.envs, timeout: Math.ceil(timeout / 1000), cpuCount: options.cpuCount, allow_internet_access: options.allowInternetAccess, nestedKvm } as never,
      params: { header: { 'Idempotency-Key': idempotencyKey } }, signal: sdk.getSignal(options.requestTimeoutMs, options.signal),
    });
  } catch (error) {
    throw new Error('nestedKvm create failed: transport error', { cause: error });
  }
  if (!response.response.ok) {
    const errorCode = response.error?.error_code;
    const code = errorCode && ['sandbox_capacity_unavailable', 'sandbox_no_compatible_node', 'snapshot_incompatible', 'snapshot_unavailable'].includes(errorCode)
      ? ` (${errorCode})`
      : '';
    throw new Error(`nestedKvm create refused: HTTP ${response.response.status}${code}`);
  }
  const receipt = response.data as Receipt | undefined;
  const sandboxId = isUuid(receipt?.sandboxID) ? receipt.sandboxID : undefined;
  let failure = `nestedKvm create failed: response did not acknowledge ${nestedKvm}`;
  if (receipt?.nestedKvm === nestedKvm) try { return sandbox(receipt, connection); } catch { failure = 'nestedKvm create failed: invalid sandbox receipt'; }
  if (sandboxId === undefined) throw new Error(failure);
  const cleanupStatus = callerKey ? 'left running' : await cleanup(sandboxId, connection) ? 'deleted' : 'cleanup unverified';
  throw new Error(`${failure}, sandbox ${sandboxId}: ${cleanupStatus}`);
}
