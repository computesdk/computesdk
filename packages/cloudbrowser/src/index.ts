import { defineBrowserProvider } from '@computesdk/provider';
import type { BrowserSession, CreateBrowserSessionOptions } from '@computesdk/provider';

export interface CloudbrowserConfig {
  apiKey?: string;
}

interface CloudbrowserSession {
  id: string;
  name: string;
  status: 'starting' | 'running' | 'pausing' | 'paused' | 'resuming' | 'restarting' | 'failed' | 'deleting';
}

interface Operation {
  id: string;
  browserId: string;
  status: 'pending' | 'running' | 'succeeded' | 'failed';
}

interface Page<T> {
  items: T[];
  nextCursor?: string | null;
}

const api = 'https://cloudbrowser.tv/api/v1';
const sessionPrefix = 'ComputeSDK ';
const sessionName = /^ComputeSDK [0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const grantName = 'ComputeSDK CDP';
const warnedOptions = new Set<string>();

class ApiError extends Error {
  constructor(readonly status: number, path: string, method: string) {
    super(`Cloudbrowser ${method} ${path.split('?')[0]} returned HTTP ${status}`);
  }
}

function createClient(config: CloudbrowserConfig) {
  const key = config.apiKey ||
    (typeof process !== 'undefined' && process.env?.CLOUDBROWSER_API_KEY);
  if (!key) {
    throw new Error(
      "Missing Cloudbrowser API key. Provide 'apiKey' in config or set CLOUDBROWSER_API_KEY. " +
      'See https://cloudbrowser.tv/docs/api-tokens for token setup.',
    );
  }

  return async function request<T>(path: string, method = 'GET', body?: object, idempotencyKey?: string): Promise<T> {
    const headers = new Headers({ Accept: 'application/json', Authorization: `Bearer ${key}` });
    if (body) headers.set('Content-Type', 'application/json');
    if (idempotencyKey) headers.set('Idempotency-Key', idempotencyKey);

    const response = await fetch(api + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new ApiError(response.status, path, method);
    return response.json() as Promise<T>;
  };
}

type Request = ReturnType<typeof createClient>;

async function waitForOperation(request: Request, operation: Operation) {
  const deadline = Date.now() + 90_000;
  while (operation.status === 'pending' || operation.status === 'running') {
    if (Date.now() >= deadline) throw new Error(`Cloudbrowser operation ${operation.id} timed out`);
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    operation = await request<Operation>(`/operations/${encodeURIComponent(operation.id)}`);
  }
  if (operation.status !== 'succeeded') throw new Error(`Cloudbrowser operation ${operation.id} failed`);
}

function browserPath(id: string) {
  return `/browsers/${encodeURIComponent(id)}`;
}

async function readSession(request: Request, id: string) {
  try {
    const browser = await request<CloudbrowserSession>(browserPath(id));
    if (!sessionName.test(browser.name)) {
      throw new Error(`Cloudbrowser browser ${id} is not managed by ComputeSDK`);
    }
    return browser;
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  }
}

async function deleteSession(request: Request, id: string) {
  try {
    const operation = await request<Operation>(browserPath(id), 'DELETE', undefined, globalThis.crypto.randomUUID());
    await waitForOperation(request, operation);
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) return;
    throw error;
  }
}

async function readConnectUrl(request: Request, id: string) {
  const path = `${browserPath(id)}/grants`;
  const { items } = await request<Page<{ id: string; name: string }>>(`${path}?audience=cdp&status=active`);
  const grant = items.find((item) => item.name === grantName);
  if (!grant) throw new Error(`ComputeSDK CDP link for browser ${id} is unavailable`);
  const { url } = await request<{ url: string }>(`${path}/${encodeURIComponent(grant.id)}/secret`);
  return secureConnectUrl(url);
}

function secureConnectUrl(url: string) {
  if (typeof url !== 'string' || !url.startsWith('wss://')) {
    throw new Error('Cloudbrowser did not return a secure CDP URL');
  }
  return url;
}

function mapStatus(browser: CloudbrowserSession): BrowserSession['status'] {
  switch (browser.status) {
    case 'starting': return 'created';
    case 'running':
    case 'pausing':
    case 'paused':
    case 'resuming':
    case 'restarting':
      return 'running';
    case 'failed': return 'failed';
    case 'deleting': return 'completed';
  }
}

function createOptions(options: CreateBrowserSessionOptions = {}) {
  for (const [name, value] of Object.entries(options)) {
    if (name === 'keepAlive' || value === undefined || value === false || warnedOptions.has(name)) continue;
    warnedOptions.add(name);
    console.warn(`[@computesdk/cloudbrowser] '${name}' is ignored because the browser API does not accept it at creation`);
  }
  return { name: sessionPrefix + globalThis.crypto.randomUUID(), autoPause: options.keepAlive !== true };
}

export const cloudbrowser = defineBrowserProvider<CloudbrowserSession, CloudbrowserConfig>({
  name: 'cloudbrowser',
  methods: {
    session: {
      create: async (config, options) => {
        const request = createClient(config);
        const operation = await request<Operation>('/browsers', 'POST', createOptions(options), globalThis.crypto.randomUUID());
        const id = operation.browserId;
        try {
          await waitForOperation(request, operation);
          const session = await request<CloudbrowserSession>(browserPath(id));
          if (session.status !== 'running') throw new Error(`Cloudbrowser browser ${id} is not running`);
          const { cdpUrl } = await request<{ cdpUrl: string }>(`${browserPath(id)}/grants`, 'POST', {
            audience: 'cdp',
            permission: 'control',
            name: grantName,
          });
          return { session, sessionId: id, connectUrl: secureConnectUrl(cdpUrl), status: mapStatus(session) };
        } catch (error) {
          try {
            await deleteSession(request, id);
          } catch (cleanupError) {
            throw new AggregateError([error, cleanupError], `Could not provision or clean up Cloudbrowser browser ${id}`);
          }
          throw error;
        }
      },
      getById: async (config, id) => {
        const request = createClient(config);
        const session = await readSession(request, id);
        if (!session) return null;
        const connectUrl = await readConnectUrl(request, id);
        return { session, sessionId: id, connectUrl, status: mapStatus(session) };
      },
      list: async (config) => {
        const request = createClient(config);
        const sessions: Array<{ session: CloudbrowserSession; sessionId: string; status: BrowserSession['status'] }> = [];
        let cursor: string | null | undefined;
        do {
          const params = new URLSearchParams({ limit: '100' });
          if (cursor) params.set('cursor', cursor);
          const page = await request<Page<CloudbrowserSession>>(`/browsers?${params}`);
          for (const session of page.items) {
            if (session.status !== 'deleting' && sessionName.test(session.name)) {
              sessions.push({ session, sessionId: session.id, status: mapStatus(session) });
            }
          }
          cursor = page.nextCursor;
        } while (cursor);
        return sessions;
      },
      destroy: async (config, id) => {
        const request = createClient(config);
        if (await readSession(request, id)) await deleteSession(request, id);
      },
      getConnectUrl: async (config, id) => {
        const request = createClient(config);
        if (!await readSession(request, id)) throw new Error(`ComputeSDK browser ${id} was not found`);
        return readConnectUrl(request, id);
      },
    },
  },
});
