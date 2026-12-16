import type { CanterConfig } from './metadata';

export interface SandboxRecord {
  id: string;
  workspaceId: string;
  name: string;
  labels?: Record<string, string>;
  phase: string;
  tier: string;
  size: string;
  createdAt: string;
  vcpus: number;
  memoryMiB: number;
  diskGiB: number;
  deleteRequested: boolean;
  failure?: string;
}

export class CanterError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter?: string) {
    super(`Canter HTTP ${status}: ${message}`);
    this.name = 'CanterError';
  }
}

export function sandboxPath(id: string): string {
  if (!/^sbx_[\w-]+$/.test(id)) throw new Error('Invalid Canter sandbox ID.');
  return `/${id}`;
}

// Use Canter's persisted state so every client sees the same removal, even
// while the control plane is still waiting for physical teardown.
export function isRemoved(record: SandboxRecord): boolean {
  return record.deleteRequested || record.phase === 'deleting' || record.phase === 'deleted';
}

export class CanterClient {
  readonly #key: string;
  readonly #workspace: string;

  constructor(config: CanterConfig) {
    this.#key = config.apiKey ?? '';
    this.#workspace = config.workspaceId ?? '';
    if (!this.#key || /\s/.test(this.#key)) throw new Error('Provide a valid Canter apiKey or CANTER_API_KEY.');
    if (!/^wrk_[\w-]+$/.test(this.#workspace)) {
      throw new Error('Provide a Canter workspaceId or CANTER_WORKSPACE_ID (wrk_...).');
    }
  }

  async request<T>(method: 'GET' | 'POST' | 'DELETE', path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(30_000);
    const response = await fetch(`https://canter.dev/v1/workspaces/${this.#workspace}/sandboxes${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.#key}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: signal ? AbortSignal.any([timeout, signal]) : timeout,
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      const message = typeof detail?.error?.message === 'string' ? detail.error.message : response.statusText;
      throw new CanterError(response.status, message.split(this.#key).join('[redacted]'), response.headers.get('retry-after') ?? undefined);
    }
    return response.json() as Promise<T>;
  }

  check(record: SandboxRecord, expectedId?: string): SandboxRecord {
    sandboxPath(record.id);
    if (record.workspaceId !== this.#workspace || (expectedId && record.id !== expectedId)) {
      throw new Error('Canter returned a different workspace or sandbox.');
    }
    return record;
  }

  async get(id: string, signal?: AbortSignal): Promise<SandboxRecord | null> {
    try {
      const record = this.check(await this.request<SandboxRecord>('GET', sandboxPath(id), undefined, signal), id);
      return isRemoved(record) ? null : record;
    } catch (err) {
      if (err instanceof CanterError && err.status === 404) return null;
      throw err;
    }
  }
}

export interface CanterSandbox {
  readonly id: string;
  readonly client: CanterClient;
}
