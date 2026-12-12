/**
 * A stand-in for Heaven's /v1 API, installed over `fetch`: Computers that
 * take a moment to start, a pool that creates a limited number at once,
 * streamed exec, and snapshots that take a moment to be ready. It answers
 * in Heaven's shapes and counts what it was asked.
 */
import { vi } from 'vitest';

interface FakeComputer {
  id: string;
  name: string;
  state: string;
  state_message?: string;
  created_at: string;
  startsAt: number;
  website?: { port: string; public: boolean };
  tags: string[];
  image?: string;
  /** The Computer, and the snapshot of it if one was named, that its disk started as. */
  copiedFrom?: { computer: string; snapshot?: string };
}

interface FakeSnapshot {
  id: string;
  computer: { id: string; name: string };
  name: string;
  note: string;
  automatic: boolean;
  state: string;
  requested_at: string;
  taken_at: string | null;
  expires_at: string | null;
  saved: string | null;
  size_bytes: string | null;
  memory: boolean;
  readyAt: number;
}

/** The fields of the requests the stand-in reads. */
interface RequestBody {
  name: string;
  names?: string[];
  computer: string;
  computers: string[];
  action: string;
  port: string;
  public: boolean;
  command: string;
  snapshots: string[];
  memory?: boolean;
  copy?: { computer: string; snapshot?: string };
  copy_tags?: boolean;
  tags?: string[];
  image?: string;
  expires?: string;
}

export interface FakeHeavenOptions {
  /** How long a new Computer is `starting` before it is `running`, in ms. */
  bootMs?: number;
  /** How many Computers the pool creates at once; one more is refused `busy`. */
  createsAtOnce?: number;
  /** One entry refused in a multi-create, after the request is accepted. */
  refuseIndex?: number;
  /** Names that end `failed` instead of `running`. */
  failing?: (name: string) => boolean;
  /** The ndjson lines a command answers, as raw text chunks (so a line or a character can be split). */
  exec?: (command: string) => string[];
  /** How long a command runs before it answers, in ms. */
  execMs?: number;
  /** How many commands the account runs at once; one more is refused `busy`. */
  commandsAtOnce?: number;
  /** How long a snapshot is `pending` before it is `ready`, in ms. */
  snapshotMs?: number;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const data = (body: unknown) => json(200, { version: 1, data: body });
const refusal = (status: number, kind: string, message: string, headers?: Record<string, string>) =>
  json(status, { version: 1, error: { kind, message } }, headers);

export function fakeHeaven(options: FakeHeavenOptions = {}) {
  const { bootMs = 30, createsAtOnce = Infinity } = options;
  const computers = new Map<string, FakeComputer>();
  /** By `COMPUTER/NAME`. */
  const snapshots = new Map<string, FakeSnapshot>();
  const counts = { create: 0, createRefused: 0, list: 0, exec: 0, execRefused: 0, mostCommandsAtOnce: 0, delete: 0, rateLimited: 0 };
  let commandsRunning = 0;
  const commands: string[] = [];
  const deleted: string[] = [];
  /** Requests to refuse as `rate_limited` before answering again. */
  let rateLimit = 0;

  const settle = () => {
    for (const computer of computers.values()) {
      if (computer.state === 'starting' && Date.now() >= computer.startsAt) {
        computer.state = options.failing?.(computer.name) ? 'failed' : 'running';
        if (computer.state === 'failed') computer.state_message = 'Its image could not be prepared.';
      }
    }
    for (const snapshot of snapshots.values()) {
      if (snapshot.state === 'pending' && Date.now() >= snapshot.readyAt) {
        snapshot.state = 'ready';
        snapshot.taken_at = new Date().toISOString();
        snapshot.saved = snapshot.memory ? 'memory' : computers.get(snapshot.computer.name)?.state === 'stopped' ? 'stopped' : 'flushed';
      }
    }
  };
  const shown = ({ memory: _memory, readyAt: _readyAt, ...snapshot }: FakeSnapshot) => snapshot;
  const starting = () => [...computers.values()].filter(computer => computer.state === 'starting').length;
  const glob = (pattern: string) => new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);

  const handler = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const method = init.method ?? 'GET';
    const body = typeof init.body === 'string' && (init.headers as Record<string, string>)?.['Content-Type'] === 'application/json'
      ? JSON.parse(init.body) as RequestBody
      : {} as RequestBody;
    settle();
    if (rateLimit > 0) {
      rateLimit -= 1;
      counts.rateLimited += 1;
      return refusal(429, 'rate_limited', 'Too many requests.', { 'Retry-After': '0.02' });
    }

    if (method === 'POST' && url.pathname === '/v1/computer/create') {
      counts.create += 1;
      const names = body.names ?? [body.name];
      if (names.length > createsAtOnce) return refusal(409, 'over_capacity', 'Too many at once.');
      if (starting() + names.length > createsAtOnce) {
        counts.createRefused += 1;
        return refusal(429, 'busy', `Pool is already creating ${createsAtOnce} Computers.`);
      }
      const source = body.copy ? computers.get(body.copy.computer) : undefined;
      if (body.copy && !source) return refusal(404, 'not_found', 'No Computer by that name or ID that you can change.');
      if (body.copy?.snapshot && snapshots.get(`${body.copy.computer}/${body.copy.snapshot}`)?.state !== 'ready') {
        return refusal(404, 'not_found', `No snapshot "${body.copy.snapshot}" of ${body.copy.computer}.`);
      }
      if (body.copy && (body.tags || body.image)) return refusal(400, 'invalid', "A copy takes its source's image, setup and settings.");
      const results = names.map((name, index) => {
        if (body.names && index === options.refuseIndex) return { name, error: { kind: 'conflict', message: 'Name taken.' } };
        const computer: FakeComputer = {
          id: `id-${name}`, name, state: 'starting', created_at: new Date().toISOString(), startsAt: Date.now() + bootMs,
          // A copy takes its source's tags unless told not to.
          tags: source ? (body.copy_tags === false ? [] : [...source.tags]) : body.tags ?? [],
          image: source ? source.image : body.image,
          copiedFrom: body.copy,
        };
        computers.set(computer.name, computer);
        return { name: computer.name, operation: { id: `op-${computer.name}`, kind: 'create', state: 'accepted' } };
      });
      return data(body.names ? { computers: results } : results[0]);
    }
    if (method === 'GET' && url.pathname === '/v1/computer/') {
      const name = url.searchParams.get('computer');
      if (name) {
        const computer = computers.get(name);
        if (!computer) return refusal(404, 'not_found', `No Computer named ${name}.`);
        return data({ computer: { computer: { id: computer.id, name, created_at: computer.created_at, lifecycle: 'active', tags: computer.tags }, state: computer.state, state_message: computer.state_message } });
      }
      counts.list += 1;
      const pattern = glob(url.searchParams.get('pattern') ?? '*');
      const tag = url.searchParams.get('tag');
      const listed = [...computers.values()].filter(computer => pattern.test(computer.name) && (!tag || computer.tags.includes(tag)));
      return data({ computers: listed, total: listed.length });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/delete') {
      counts.delete += 1;
      const results = body.computers.map(name => {
        if (!computers.delete(name)) return { computer: { name }, error: { kind: 'not_found', message: `No Computer named ${name}.` } };
        deleted.push(name);
        // A Computer's snapshots are deleted with it.
        for (const key of [...snapshots.keys()]) if (key.startsWith(`${name}/`)) snapshots.delete(key);
        return { computer: { name }, operation: { id: `del-${name}`, kind: 'delete', state: 'accepted' } };
      });
      return data({ results });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/modify') {
      const computer = computers.get(body.computer);
      if (!computer) return refusal(404, 'not_found', `No Computer named ${body.computer}.`);
      if (body.action === 'website') computer.website = { port: body.port, public: body.public };
      if (body.action === 'tag') computer.tags.push(...(body.tags ?? []));
      if (body.action === 'stop') computer.state = 'stopped';
      if (body.action === 'pause') computer.state = 'paused';
      if (body.action === 'resume') computer.state = 'running';
      return data({ operation: { id: `op-${body.action}`, kind: body.action, state: 'complete' } });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/snapshot/create') {
      const computer = computers.get(body.computer);
      if (!computer) return refusal(404, 'not_found', 'No Computer by that name or ID that you can change.');
      if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(body.name)) return refusal(400, 'invalid', 'Snapshot names are 1 to 63 lowercase letters, digits and hyphens.');
      const snapshot: FakeSnapshot = {
        id: `snap-${snapshots.size + 1}`, computer: { id: computer.id, name: computer.name }, name: body.name, note: '', automatic: false,
        state: 'pending', requested_at: new Date().toISOString(), taken_at: null,
        expires_at: body.expires === 'never' ? null : new Date(Date.now() + 7 * 86_400_000).toISOString(),
        saved: null, size_bytes: null, memory: body.memory === true, readyAt: Date.now() + (options.snapshotMs ?? 20),
      };
      snapshots.set(`${computer.name}/${snapshot.name}`, snapshot);
      return data({ operation: { id: `snapshot:${computer.name}/${snapshot.name}`, kind: 'snapshot', state: 'accepted' }, snapshot: shown(snapshot) });
    }
    if (method === 'GET' && url.pathname === '/v1/operation/') {
      // A held read: it answers when the snapshot the operation takes is ready.
      const id = url.searchParams.get('operation') ?? '';
      const snapshot = snapshots.get(id.replace(/^snapshot:/, ''));
      if (!snapshot) return refusal(404, 'not_found', 'No such operation.');
      await new Promise(resolve => setTimeout(resolve, Math.max(0, snapshot.readyAt - Date.now())));
      settle();
      return data({ operation: { id, kind: 'snapshot', state: 'complete' } });
    }
    if (method === 'GET' && url.pathname === '/v1/computer/snapshot/') {
      const computer = url.searchParams.get('computer');
      const name = url.searchParams.get('snapshot');
      if (name) {
        const snapshot = snapshots.get(`${computer}/${name}`);
        return snapshot ? data({ snapshot: shown(snapshot) }) : refusal(404, 'not_found', `No snapshot "${name}" of ${computer}.`);
      }
      const listed = [...snapshots.values()].filter(snapshot => !computer || snapshot.computer.name === computer).reverse();
      return data({ snapshots: listed.map(shown), total: listed.length });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/snapshot/delete') {
      if (!computers.has(body.computer)) return refusal(404, 'not_found', 'No Computer by that name or ID that you can change.');
      const results = body.snapshots.map(name => {
        if (!snapshots.delete(`${body.computer}/${name}`)) return { snapshot: { name }, error: { kind: 'not_found', message: `No snapshot "${name}" of ${body.computer}.` } };
        return { snapshot: { name }, operation: { id: `del-${name}`, kind: 'snapshot_delete', state: 'accepted' } };
      });
      return data({ results });
    }
    if (method === 'GET' && url.pathname === '/v1/template/') {
      return data({ templates: [
        { name: 'quake', label: 'Quake', logo: 'github', image: 'quake-1', available: false },
        { name: 'go', label: 'Go', logo: 'braces', image: 'go-1', available: true },
      ] });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/exec' && !url.searchParams.has('upload')) {
      if (commandsRunning >= (options.commandsAtOnce ?? Infinity)) {
        counts.execRefused += 1;
        return refusal(429, 'busy', 'You have as many streamed commands, file transfers and exports running as you may.');
      }
      counts.exec += 1;
      commandsRunning += 1;
      counts.mostCommandsAtOnce = Math.max(counts.mostCommandsAtOnce, commandsRunning);
      commands.push(body.command);
      const chunks = options.exec?.(body.command) ?? ['{"exit_code":0}\n'];
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          if (options.execMs) await new Promise(resolve => setTimeout(resolve, options.execMs));
          for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
          commandsRunning -= 1;
          controller.close();
        },
      });
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
    }
    return refusal(404, 'not_found', `${method} ${url.pathname} is not part of the stand-in.`);
  };

  vi.stubGlobal('fetch', vi.fn(handler));
  return {
    computers,
    snapshots,
    counts,
    commands,
    deleted,
    rateLimitNext: (requests: number) => { rateLimit = requests; },
  };
}

/** One ndjson line of streamed exec output. */
export const out = (text: string) => `${JSON.stringify({ stdout: Buffer.from(text).toString('base64') })}\n`;
export const err = (text: string) => `${JSON.stringify({ stderr: Buffer.from(text).toString('base64') })}\n`;
export const exit = (code: number) => `${JSON.stringify({ exit_code: code })}\n`;
