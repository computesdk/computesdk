/**
 * MeDo Sandbox Control-Plane HTTP Client.
 *
 * Zero external dependencies — built on Node 18+ native `fetch`.
 */

import {
  MEDO_DEFAULT_API_URL,
  MEDO_DEFAULT_DOMAIN,
  MEDO_DEFAULT_ENVD_URL,
  type MedoConfig,
} from './metadata';

export interface CreateSandboxBody {
  templateID?: string;
  image?: string;
  snapshotID?: string;
  timeout?: number;
  cpuCount?: number;
  memoryMB?: number;
  envVars?: Record<string, string>;
  metadata?: Record<string, string>;
  secure?: boolean;
  allow_internet_access?: boolean;
  network?: {
    allowOut?: string[];
    denyOut?: string[];
    dnsServers?: string[];
    allowPublicTraffic?: boolean;
  };
  lifecycle?: {
    onTimeout?: string;
    autoResume?: boolean;
    pausedRetentionMs?: number;
  };
  autoPause?: boolean;
}

export interface CreatedSandboxResponse {
  templateID: string;
  image?: string;
  sandboxID: string;
  alias?: string;
  clientID: string;
  envdVersion: string;
  envdAccessToken?: string;
  domain?: string;
}

export interface SandboxDetailResponse {
  templateID: string;
  image?: string;
  alias?: string;
  sandboxID: string;
  clientID: string;
  startedAt: string;
  endAt: string;
  envdVersion: string;
  envdAccessToken?: string;
  cpuCount: number;
  memoryMB: number;
  diskSizeMB: number;
  metadata?: Record<string, string>;
  state: 'running' | 'paused';
  domain?: string;
}

export interface ListedSandboxResponse {
  templateID: string;
  image?: string;
  alias?: string;
  sandboxID: string;
  clientID: string;
  startedAt: string;
  endAt: string;
  cpuCount: number;
  memoryMB: number;
  diskSizeMB: number;
  metadata?: Record<string, string>;
  state: 'running' | 'paused';
  envdVersion: string;
}

export interface CreateSnapshotBody {
  name?: string;
  memory?: boolean;
  scope?: 'disk' | 'full';
  filesystemOnly?: boolean;
  metadata?: Record<string, string>;
}

export interface SnapshotInfoResponse {
  snapshotID: string;
  names: string[];
  sandboxID?: string;
  templateID?: string;
  image?: string;
  memory: boolean;
  cpuCount?: number;
  memoryMB?: number;
  diskSizeMB?: number;
  sizeBytes?: number;
  metadata?: Record<string, string>;
  createdAt: string;
}

export interface ForkResultItem {
  sandbox?: CreatedSandboxResponse;
  error?: { code?: number; message?: string };
}

export type ForkSandboxResponse =
  | CreatedSandboxResponse
  | { sandboxes?: CreatedSandboxResponse[] }
  | Array<CreatedSandboxResponse | ForkResultItem>;

export interface PullImageResponse {
  image: string;
  canonicalRef: string;
  manifestDigest: string;
  blobDigest: string;
  sizeMB: number;
  cacheHit: boolean;
  seedReady: boolean;
  node: string;
}

export class MedoAPIError extends Error {
  readonly status: number;
  readonly responseBody?: string;

  constructor(status: number, message: string, responseBody?: string) {
    super(message);
    this.name = 'MedoAPIError';
    this.status = status;
    this.responseBody = responseBody;
  }

  get isRateLimited(): boolean {
    return this.status === 429;
  }

  get isUnauthorized(): boolean {
    return this.status === 401 || this.status === 403;
  }

  get isNotFound(): boolean {
    return this.status === 404;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const MAX_CONTROL_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_CONTROL_ERROR_BYTES = 64 * 1024;
const MAX_SNAPSHOT_PAGES = 100;

async function readBoundedText(res: Response, maxBytes: number, label: string): Promise<string> {
  const contentLength = Number(res.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new MedoAPIError(413, `${label} response (${contentLength} bytes) exceeds ${maxBytes} bytes`);
  }
  if (!res.body) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new MedoAPIError(413, `${label} response exceeds ${maxBytes} bytes`);
    }
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let total = 0;
  let out = '';
  try {
    let step = await reader.read();
    while (!step.done) {
      const chunk = step.value;
      if (chunk && chunk.byteLength > 0) {
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new MedoAPIError(413, `${label} response exceeds ${maxBytes} bytes`);
        }
        out += decoder.decode(chunk, { stream: true });
      }
      step = await reader.read();
    }
    out += decoder.decode();
    return out;
  } finally {
    reader.releaseLock();
  }
}

function envVar(name: string): string {
  return (typeof process !== 'undefined' && process.env?.[name]?.trim()) || '';
}

export function resolveApiKey(config: MedoConfig): string {
  return (config.apiKey || envVar('MEDO_API_KEY')).trim();
}

export function resolveDomain(config: MedoConfig): string {
  return (config.domain || envVar('MEDO_DOMAIN')).trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

export function resolveApiUrl(config: MedoConfig): string {
  const explicit = (config.apiUrl || envVar('MEDO_API_URL')).trim();
  if (explicit) {
    return explicit.replace(/\/+$/, '');
  }
  const domain = resolveDomain(config);
  if (domain) {
    const scheme = isLocalDomain(domain) ? 'http' : 'https';
    return `${scheme}://api.${domain}`;
  }
  return MEDO_DEFAULT_API_URL;
}

export function resolveEnvdUrlTemplate(config: MedoConfig): string {
  return (config.envdUrl || envVar('MEDO_ENVD_URL')).trim().replace(/\/+$/, '');
}

export function resolveDefaultTemplate(config: MedoConfig): string {
  return (config.defaultTemplate || envVar('MEDO_TEMPLATE_ID') || 'base').trim();
}

export function isLocalDomain(domain: string): boolean {
  const lower = domain.toLowerCase();
  return (
    lower === 'localhost' ||
    lower.startsWith('localhost:') ||
    lower.endsWith('.localhost') ||
    lower.startsWith('127.') ||
    lower.startsWith('[::1]')
  );
}

export function resolveEnvdBaseUrl(
  config: MedoConfig,
  sandboxId: string,
  responseDomain?: string
): string {
  const tmpl = resolveEnvdUrlTemplate(config);
  if (tmpl) {
    return tmpl.includes('{sandboxId}')
      ? tmpl.replace(/\{sandboxId\}/g, encodeURIComponent(sandboxId))
      : tmpl;
  }
  const rawDomain = (responseDomain || resolveDomain(config)).trim();
  if (!rawDomain) {
    return MEDO_DEFAULT_ENVD_URL;
  }
  const hasScheme = /^https?:\/\//i.test(rawDomain);
  const scheme = hasScheme
    ? rawDomain.slice(0, rawDomain.indexOf('://')).toLowerCase()
    : isLocalDomain(rawDomain)
      ? 'http'
      : 'https';
  const host = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (config.envdPort !== undefined) {
    return `${scheme}://${config.envdPort}-${sandboxId}.${host}`;
  }
  // On MeDo's default public domain, sandbox-envd traffic routes through the
  // apex gateway endpoint with `E2b-Sandbox-Id` header routing.
  if (host.toLowerCase() === MEDO_DEFAULT_DOMAIN) {
    return MEDO_DEFAULT_ENVD_URL;
  }
  return `${scheme}://${sandboxId}-envd.${host}/envd`;
}

export function resolvePortHost(
  config: MedoConfig,
  sandboxId: string,
  port: number,
  responseDomain?: string
): string {
  const rawDomain = (responseDomain || resolveDomain(config) || MEDO_DEFAULT_DOMAIN).trim();
  const host = rawDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  return `${port}-${sandboxId}.${host}`;
}

function createRequestSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`MeDo control-plane request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const onCallerAbort = () => controller.abort(callerSignal?.reason);
  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
    } else {
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener('abort', onCallerAbort);
      }
    },
  };
}

export class MedoControlClient {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly requestTimeoutMs: number;

  constructor(private readonly config: MedoConfig) {
    this.apiKey = resolveApiKey(config);
    if (!this.apiKey) {
      throw new Error(
        'Missing MeDo API key.\n\n' +
          'Visit https://medo.dev/ (or contact miaoda@baidu.com) to obtain an API key.\n' +
          'Then pass it via medo({ apiKey: "..." }) or set the MEDO_API_KEY environment variable.'
      );
    }
    this.baseUrl = resolveApiUrl(config);
    this.requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      signal?: AbortSignal;
      acceptNotFound?: boolean;
      rawResponse?: boolean;
    } = {}
  ): Promise<{ data: T; headers: Headers; status: number }> {
    const { signal, cleanup } = createRequestSignal(this.requestTimeoutMs, options.signal);
    try {
      const headers: Record<string, string> = {
        'X-API-Key': this.apiKey,
        Accept: 'application/json',
      };
      let bodyStr: string | undefined;
      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        bodyStr = JSON.stringify(options.body);
      }

      const res = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers,
        body: bodyStr,
        signal,
      });

      if (res.status === 404 && options.acceptNotFound) {
        return { data: undefined as T, headers: res.headers, status: 404 };
      }

      const text = await readBoundedText(
        res,
        res.ok ? MAX_CONTROL_RESPONSE_BYTES : MAX_CONTROL_ERROR_BYTES,
        `${method} ${path}`
      );
      if (!res.ok) {
        let message = `${method} ${path} failed with HTTP ${res.status}`;
        if (text) {
          try {
            const parsed = JSON.parse(text) as { message?: string; error?: string };
            if (parsed.message) message = parsed.message;
            else if (parsed.error) message = parsed.error;
            else message = `${message}: ${text.slice(0, 300)}`;
          } catch {
            message = `${message}: ${text.slice(0, 300)}`;
          }
        }
        throw new MedoAPIError(res.status, message, text);
      }

      if (res.status === 204 || !text) {
        return { data: undefined as T, headers: res.headers, status: res.status };
      }
      return { data: JSON.parse(text) as T, headers: res.headers, status: res.status };
    } finally {
      cleanup();
    }
  }

  async createSandbox(body: CreateSandboxBody, signal?: AbortSignal): Promise<CreatedSandboxResponse> {
    const { data } = await this.request<CreatedSandboxResponse>('POST', '/sandboxes', { body, signal });
    return data;
  }

  async getSandbox(sandboxId: string, signal?: AbortSignal): Promise<SandboxDetailResponse | null> {
    const { data, status } = await this.request<SandboxDetailResponse | undefined>(
      'GET',
      `/sandboxes/${encodeURIComponent(sandboxId)}`,
      { signal, acceptNotFound: true }
    );
    return status === 404 || !data ? null : data;
  }

  async listSandboxes(signal?: AbortSignal): Promise<ListedSandboxResponse[]> {
    const { data } = await this.request<ListedSandboxResponse[]>('GET', '/v2/sandboxes', { signal });
    return Array.isArray(data) ? data : [];
  }

  async deleteSandbox(sandboxId: string, signal?: AbortSignal): Promise<void> {
    await this.request<void>('DELETE', `/sandboxes/${encodeURIComponent(sandboxId)}`, {
      signal,
      acceptNotFound: true,
    });
  }

  async setTimeout(sandboxId: string, timeoutSeconds: number, signal?: AbortSignal): Promise<void> {
    await this.request<void>('POST', `/sandboxes/${encodeURIComponent(sandboxId)}/timeout`, {
      body: { timeout: Math.max(1, Math.ceil(timeoutSeconds)) },
      signal,
    });
  }

  async pauseSandbox(sandboxId: string, signal?: AbortSignal): Promise<void> {
    await this.request<void>('POST', `/sandboxes/${encodeURIComponent(sandboxId)}/pause`, { signal });
  }

  async resumeSandbox(
    sandboxId: string,
    timeoutSeconds?: number,
    signal?: AbortSignal
  ): Promise<CreatedSandboxResponse> {
    const body = timeoutSeconds ? { timeout: Math.max(1, Math.ceil(timeoutSeconds)) } : {};
    const { data } = await this.request<CreatedSandboxResponse>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/resume`,
      { body, signal }
    );
    return data;
  }

  async connectSandbox(
    sandboxId: string,
    timeoutSeconds?: number,
    signal?: AbortSignal
  ): Promise<CreatedSandboxResponse> {
    const body = timeoutSeconds ? { timeout: Math.max(1, Math.ceil(timeoutSeconds)) } : {};
    const { data } = await this.request<CreatedSandboxResponse>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/connect`,
      { body, signal }
    );
    return data;
  }

  async forkSandbox(
    sandboxId: string,
    options: { count?: number; timeoutSeconds?: number } = {},
    signal?: AbortSignal
  ): Promise<CreatedSandboxResponse[]> {
    const body: Record<string, number> = {};
    if (options.count !== undefined) body.count = options.count;
    if (options.timeoutSeconds !== undefined) body.timeout = Math.max(1, Math.ceil(options.timeoutSeconds));
    const { data } = await this.request<ForkSandboxResponse>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/fork`,
      { body, signal }
    );
    if (Array.isArray(data)) {
      const out: CreatedSandboxResponse[] = [];
      for (const item of data) {
        if (!item) continue;
        if ('sandbox' in item && item.sandbox?.sandboxID) {
          out.push(item.sandbox);
        } else if ('sandboxID' in item && item.sandboxID) {
          out.push(item);
        }
      }
      return out;
    }
    if (data && 'sandboxes' in data && Array.isArray(data.sandboxes)) {
      return data.sandboxes;
    }
    if (data && 'sandboxID' in data && data.sandboxID) {
      return [data];
    }
    return [];
  }

  async resizeSandbox(
    sandboxId: string,
    options: { cpuCount?: number; memoryMB?: number },
    signal?: AbortSignal
  ): Promise<SandboxDetailResponse> {
    const { data } = await this.request<SandboxDetailResponse>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/resize`,
      { body: options, signal }
    );
    return data;
  }

  async createSnapshot(
    sandboxId: string,
    body: CreateSnapshotBody = {},
    signal?: AbortSignal
  ): Promise<SnapshotInfoResponse> {
    const { data } = await this.request<SnapshotInfoResponse>(
      'POST',
      `/sandboxes/${encodeURIComponent(sandboxId)}/snapshots`,
      { body, signal }
    );
    return data;
  }

  async listSnapshots(
    options: { sandboxId?: string; name?: string; limit?: number } = {},
    signal?: AbortSignal
  ): Promise<SnapshotInfoResponse[]> {
    const items: SnapshotInfoResponse[] = [];
    const seenTokens = new Set<string>();
    let nextToken: string | null = null;
    let pages = 0;
    do {
      pages += 1;
      const params = new URLSearchParams();
      if (options.sandboxId) params.set('sandboxID', options.sandboxId);
      if (options.name) params.set('name', options.name);
      params.set('limit', '100');
      if (nextToken) params.set('nextToken', nextToken);

      const { data, headers } = await this.request<SnapshotInfoResponse[]>(
        'GET',
        `/snapshots?${params.toString()}`,
        { signal }
      );
      if (Array.isArray(data)) items.push(...data);
      if (options.limit !== undefined && items.length >= options.limit) {
        return items.slice(0, options.limit);
      }

      const candidate = headers.get('x-next-token')?.trim() || null;
      if (!candidate || seenTokens.has(candidate) || pages >= MAX_SNAPSHOT_PAGES) {
        break;
      }
      seenTokens.add(candidate);
      nextToken = candidate;
    } while (nextToken);
    return items;
  }

  async deleteSnapshot(snapshotId: string, signal?: AbortSignal): Promise<void> {
    await this.request<void>('DELETE', `/snapshots/${encodeURIComponent(snapshotId)}`, {
      signal,
      acceptNotFound: true,
    });
  }

  async pullImage(
    image: string,
    options: { warmSeed?: boolean; templateID?: string } = {},
    signal?: AbortSignal
  ): Promise<PullImageResponse> {
    const { data } = await this.request<PullImageResponse>('POST', '/images/pull', {
      body: { image, ...options },
      signal,
    });
    return data;
  }

  get configSnapshot(): MedoConfig {
    return this.config;
  }
}
