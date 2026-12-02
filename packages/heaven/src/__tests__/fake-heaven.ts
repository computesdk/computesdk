/**
 * A stand-in for Heaven's /v1 API, installed over `fetch`: Computers that
 * take a moment to start, a pool that creates a limited number at once, and
 * streamed exec. It answers in Heaven's shapes and counts what it was asked.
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
}

/** The fields of the requests the stand-in reads. */
interface RequestBody {
  name: string;
  computer: string;
  computers: string[];
  action: string;
  port: string;
  public: boolean;
  command: string;
}

export interface FakeHeavenOptions {
  /** How long a new Computer is `starting` before it is `running`, in ms. */
  bootMs?: number;
  /** How many Computers the pool creates at once; one more is refused `busy`. */
  createsAtOnce?: number;
  /** Names that end `failed` instead of `running`. */
  failing?: (name: string) => boolean;
  /** The ndjson lines a command answers, as raw text chunks (so a line or a character can be split). */
  exec?: (command: string) => string[];
  /** How long a command runs before it answers, in ms. */
  execMs?: number;
  /** How many commands the account runs at once; one more is refused `busy`. */
  commandsAtOnce?: number;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const data = (body: unknown) => json(200, { version: 1, data: body });
const refusal = (status: number, kind: string, message: string, headers?: Record<string, string>) =>
  json(status, { version: 1, error: { kind, message } }, headers);

export function fakeHeaven(options: FakeHeavenOptions = {}) {
  const { bootMs = 30, createsAtOnce = Infinity } = options;
  const computers = new Map<string, FakeComputer>();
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
  };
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
      if (starting() >= createsAtOnce) {
        counts.createRefused += 1;
        return refusal(429, 'busy', `Pool is already creating ${createsAtOnce} Computers.`);
      }
      const computer: FakeComputer = {
        id: `id-${body.name}`, name: body.name, state: 'starting', created_at: new Date().toISOString(), startsAt: Date.now() + bootMs,
      };
      computers.set(computer.name, computer);
      return data({ name: computer.name, operation: { id: `op-${computer.name}`, kind: 'create', state: 'accepted' } });
    }
    if (method === 'GET' && url.pathname === '/v1/computer/') {
      const name = url.searchParams.get('computer');
      if (name) {
        const computer = computers.get(name);
        if (!computer) return refusal(404, 'not_found', `No Computer named ${name}.`);
        return data({ computer: { computer: { id: computer.id, name, created_at: computer.created_at, lifecycle: 'active' }, state: computer.state, state_message: computer.state_message } });
      }
      counts.list += 1;
      const pattern = glob(url.searchParams.get('pattern') ?? '*');
      return data({ computers: [...computers.values()].filter(computer => pattern.test(computer.name)), total: computers.size });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/delete') {
      counts.delete += 1;
      const results = body.computers.map(name => {
        if (!computers.delete(name)) return { computer: { name }, error: { kind: 'not_found', message: `No Computer named ${name}.` } };
        deleted.push(name);
        return { computer: { name }, operation: { id: `del-${name}`, kind: 'delete', state: 'accepted' } };
      });
      return data({ results });
    }
    if (method === 'POST' && url.pathname === '/v1/computer/modify') {
      const computer = computers.get(body.computer);
      if (!computer) return refusal(404, 'not_found', `No Computer named ${body.computer}.`);
      if (body.action === 'website') computer.website = { port: body.port, public: body.public };
      if (body.action === 'pause') computer.state = 'paused';
      if (body.action === 'resume') computer.state = 'running';
      return data({ operation: { id: `op-${body.action}`, kind: body.action, state: 'complete' } });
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
