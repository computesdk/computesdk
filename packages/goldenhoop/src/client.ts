import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import type { CommandResult, RunCommandOptions } from 'computesdk';

export const MAX_FILE_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_EVENT_LENGTH = 2 * 1024 * 1024;
const POLL_INTERVAL_MS = 100;
const DEFAULT_COMMAND_SECONDS = 300;

export interface SandboxRecord {
  id: string;
  profile: string;
  image: string;
  state: string;
  cleanup: string;
  created_at: string;
  expires_at: string;
}

interface SandboxPage {
  items: SandboxRecord[];
  next_cursor: string | null;
}

interface Operation {
  id: string;
  resource_id: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed' | 'cancelled';
}

interface Execution {
  id: string;
  sandbox_id: string;
  state: string;
  exit_code: number | null;
  output_truncated: boolean;
  cleanup: string;
}

interface ExecutionEvent {
  sequence: number;
  execution_id: string;
  kind: string;
  data: Record<string, unknown>;
}

interface RequestOptions {
  signal?: AbortSignal;
  deadline?: number;
  body?: string;
  idempotencyKey?: string;
  lastEventId?: string;
  stream?: boolean;
}

export class GoldenHoopHttpError extends Error {
  constructor(readonly status: number, method: string, path: string) {
    super(`GoldenHoop ${method} ${path.split('?')[0]} returned HTTP ${status}`);
  }
}

class GoldenHoopTransportError extends Error {}

class GoldenHoopProtocolError extends Error {}

export class GoldenHoopMutationUnknownError extends Error {
  constructor(readonly idempotencyKey: string, method: string, path: string) {
    super(`GoldenHoop ${method} ${path} outcome is unknown (idempotency key ${idempotencyKey})`);
  }
}

export function milliseconds(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`GoldenHoop ${field} must be a positive integer in milliseconds`);
  }
  return value;
}

export function wholeSeconds(value: number, field: string): number {
  const checked = milliseconds(value, field);
  if (checked % 1000 !== 0) {
    throw new Error(`GoldenHoop ${field} requires whole seconds (a multiple of 1000 ms)`);
  }
  return checked / 1000;
}

export function sandboxPath(id: string): string {
  return `/v1/sandboxes/${uuid(id)}`;
}

function uuid(id: string): string {
  if (typeof id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) {
    throw new Error('GoldenHoop expected a UUID');
  }
  return id.toLowerCase();
}

export function collected(sandbox: SandboxRecord): boolean {
  return sandbox.cleanup === 'complete' &&
    (sandbox.state === 'terminated' || sandbox.state === 'failed');
}

export function decodeBase64(value: unknown, limit: number): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4) {
    throw new Error('GoldenHoop returned invalid or oversized binary content');
  }
  const data = Buffer.from(value, 'base64');
  if (data.length > limit || data.toString('base64') !== value) {
    throw new Error('GoldenHoop returned invalid or oversized binary content');
  }
  return data;
}

function remaining(deadline: number): number {
  const time = Math.ceil(deadline - performance.now());
  if (time < 1) throw new Error('GoldenHoop timed out waiting for the API');
  return Math.min(time, 2_147_483_647);
}

function pause(deadline: number, signal?: AbortSignal): Promise<void> {
  return delay(Math.min(POLL_INTERVAL_MS, remaining(deadline)), undefined, { signal });
}

export class GoldenHoopClient {
  readonly #token: string;

  constructor(
    private readonly endpoint: string,
    token: string,
    private readonly requestTimeoutMs: number,
    private readonly waitTimeoutMs: number,
  ) {
    this.#token = token;
  }

  private async request(method: string, path: string, options: RequestOptions = {}): Promise<Response> {
    const limit = options.deadline === undefined ? this.requestTimeoutMs : remaining(options.deadline);
    const timer = AbortSignal.timeout(options.stream ? limit : Math.min(limit, this.requestTimeoutMs));
    const signal = options.signal ? AbortSignal.any([options.signal, timer]) : timer;
    const headers: Record<string, string> = {
      accept: options.stream ? 'text/event-stream' : 'application/json',
      authorization: `Bearer ${this.#token}`,
    };
    if (options.body) headers['content-type'] = 'application/json';
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;
    if (options.lastEventId) headers['last-event-id'] = options.lastEventId;

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}${path}`, {
        method,
        headers,
        body: options.body,
        redirect: 'manual',
        signal,
      });
    } catch {
      options.signal?.throwIfAborted();
      throw new GoldenHoopTransportError(`GoldenHoop ${method} ${path.split('?')[0]} did not return a response`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new GoldenHoopHttpError(response.status, method, path);
    }
    return response;
  }

  async json<T>(method: string, path: string, options?: RequestOptions): Promise<T> {
    const response = await this.request(method, path, options);
    const content = await response.text().catch(() => {
      throw new GoldenHoopTransportError(`GoldenHoop ${method} ${path.split('?')[0]} response was interrupted`);
    });
    try {
      return JSON.parse(content) as T;
    } catch {
      throw new GoldenHoopProtocolError(`GoldenHoop ${method} ${path.split('?')[0]} returned invalid JSON`);
    }
  }

  async send(method: string, path: string, body?: object): Promise<void> {
    const response = await this.request(method, path, { body: body === undefined ? undefined : JSON.stringify(body) });
    await response.body?.cancel();
  }

  private async mutate<T>(
    method: 'POST' | 'DELETE',
    path: string,
    input: object | undefined,
    deadline = performance.now() + this.waitTimeoutMs,
  ): Promise<T> {
    const idempotencyKey = randomUUID();
    const body = input === undefined ? undefined : JSON.stringify(input);
    for (let attempt = 0; attempt < 3 && performance.now() < deadline; attempt += 1) {
      try {
        return await this.json<T>(method, path, { body, deadline, idempotencyKey });
      } catch (error) {
        if (error instanceof GoldenHoopProtocolError) break;
        if (!(error instanceof GoldenHoopTransportError)) throw error;
      }
      const time = deadline - performance.now();
      if (attempt < 2 && time > POLL_INTERVAL_MS) await delay(POLL_INTERVAL_MS);
    }
    throw new GoldenHoopMutationUnknownError(idempotencyKey, method, path);
  }

  async inspect(id: string, deadline?: number, signal?: AbortSignal): Promise<SandboxRecord> {
    const sandbox = await this.json<SandboxRecord>('GET', sandboxPath(id), { deadline, signal });
    if (sandbox.id !== uuid(id)) throw new Error('GoldenHoop returned a different sandbox ID');
    return sandbox;
  }

  async list(): Promise<SandboxRecord[]> {
    const deadline = performance.now() + this.waitTimeoutMs;
    const items: SandboxRecord[] = [];
    let after: string | null = null;
    do {
      const query = new URLSearchParams({ limit: '100' });
      if (after) query.set('after', after);
      const page: SandboxPage = await this.json('GET', `/v1/sandboxes?${query}`, { deadline });
      items.push(...page.items.filter((item) => !collected(item)));
      const next = page.next_cursor === null ? null : uuid(page.next_cursor);
      if (after && next && next <= after) throw new Error('GoldenHoop returned a non-advancing sandbox cursor');
      after = next;
    } while (after);
    return items;
  }

  private async waitForOperation(
    operation: Operation,
    sandboxId: string,
    deadline: number,
    signal?: AbortSignal,
  ): Promise<void> {
    const operationId = uuid(operation.id);
    for (;;) {
      signal?.throwIfAborted();
      if (operation.id !== operationId || operation.resource_id !== sandboxId) {
        throw new Error('GoldenHoop returned a mismatched sandbox operation');
      }
      if (operation.state === 'succeeded') return;
      if (operation.state !== 'pending' && operation.state !== 'running') {
        throw new Error(`GoldenHoop operation ${operationId} did not succeed`);
      }
      await pause(deadline, signal);
      operation = await this.json<Operation>('GET', `/v1/operations/${operationId}`, { deadline, signal });
    }
  }

  async create(body: object, signal?: AbortSignal): Promise<SandboxRecord> {
    signal?.throwIfAborted();
    const deadline = performance.now() + this.waitTimeoutMs;
    // Obtain the accepted sandbox ID even if the caller aborts while POST is in flight.
    const { sandbox, operation } = await this.mutate<{ sandbox: SandboxRecord; operation: Operation }>(
      'POST', '/v1/sandboxes', body, deadline,
    );
    try {
      await this.waitForOperation(operation, uuid(sandbox.id), deadline, signal);
      const running = await this.inspect(sandbox.id, deadline, signal);
      if (running.state !== 'running') throw new Error('GoldenHoop sandbox is not running after creation');
      return running;
    } catch (error) {
      try {
        await this.destroy(sandbox.id);
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], `GoldenHoop could not confirm cleanup of ${sandbox.id}`);
      }
      throw error;
    }
  }

  async destroy(id: string): Promise<void> {
    const deadline = performance.now() + this.waitTimeoutMs;
    if (collected(await this.inspect(id, deadline))) return;
    const operation = await this.mutate<Operation>('DELETE', sandboxPath(id), undefined, deadline);
    await this.waitForOperation(operation, uuid(id), deadline);
    while (!collected(await this.inspect(id, deadline))) {
      await pause(deadline);
    }
  }

  async run(id: string, argv: string[], options: RunCommandOptions = {}): Promise<CommandResult> {
    if (options.background) throw new Error('GoldenHoop runCommand does not support background mode');
    const started = performance.now();
    const seconds = options.timeout === undefined
      ? DEFAULT_COMMAND_SECONDS
      : wholeSeconds(options.timeout, 'command timeout');
    const accepted = await this.mutate<Execution>('POST', `${sandboxPath(id)}/commands`, {
      argv,
      cwd: options.cwd,
      env: options.env,
      timeout_seconds: seconds,
      max_output_bytes: MAX_OUTPUT_BYTES,
    });
    if (accepted.sandbox_id !== uuid(id)) throw new Error('GoldenHoop returned an execution for a different sandbox');
    const executionId = uuid(accepted.id);
    const deadline = performance.now() + seconds * 1000 + this.waitTimeoutMs;
    const command = new CommandOutput(uuid(id), executionId, started, options);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const stream = await this.request('GET', `/v1/executions/${executionId}/events`, {
          lastEventId: `${executionId}:${command.cursor}`,
          deadline,
          stream: true,
        });
        for await (const frame of frames(stream)) {
          const result = command.accept(frame);
          if (result) return result;
        }
      } catch (error) {
        if (!(error instanceof GoldenHoopTransportError)) throw error;
      }
      if (attempt < 2) await pause(deadline);
    }
    throw new Error(`GoldenHoop execution ${executionId} ended observation without a confirmed result`);
  }
}

interface Frame {
  id: string;
  event: string;
  data: string[];
}

async function* frames(response: Response): AsyncGenerator<Frame> {
  if (!response.body || !response.headers.get('content-type')?.startsWith('text/event-stream')) {
    await response.body?.cancel();
    throw new Error('GoldenHoop did not return an execution event stream');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let pending = '';
  let frame: Frame = { id: '', event: '', data: [] };
  let frameLength = 0;
  try {
    for (;;) {
      const chunk = await reader.read().catch(() => {
        throw new GoldenHoopTransportError('GoldenHoop execution event stream was interrupted');
      });
      if (chunk.done) return;
      pending += decoder.decode(chunk.value, { stream: true });
      let newline = pending.indexOf('\n');
      while (newline !== -1) {
        const line = pending.slice(0, newline).replace(/\r$/, '');
        pending = pending.slice(newline + 1);
        if (!line) {
          if (frame.data.length) yield frame;
          frame = { id: '', event: '', data: [] };
          frameLength = 0;
        } else if (!line.startsWith(':')) {
          frameLength += line.length + 1;
          if (frameLength > MAX_EVENT_LENGTH) throw new Error('GoldenHoop execution event is too large');
          const colon = line.indexOf(':');
          if (colon !== -1) {
            const field = line.slice(0, colon);
            const value = line.slice(colon + 1).replace(/^ /, '');
            if (field === 'data') frame.data.push(value);
            if (field === 'id') frame.id = value;
            if (field === 'event') frame.event = value;
          }
        }
        newline = pending.indexOf('\n');
      }
      if (pending.length + frameLength > MAX_EVENT_LENGTH) {
        throw new Error('GoldenHoop execution event is too large');
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

class CommandOutput {
  cursor = 0;
  private bytes = 0;
  private stdout: string[] = [];
  private stderr: string[] = [];
  private stdoutDecoder = new StringDecoder('utf8');
  private stderrDecoder = new StringDecoder('utf8');

  constructor(
    private readonly sandboxId: string,
    private readonly executionId: string,
    private readonly started: number,
    private readonly options: RunCommandOptions,
  ) {}

  accept(frame: Frame): CommandResult | undefined {
    if (frame.event !== 'execution') throw new Error('GoldenHoop sent an unexpected execution event');
    let event: ExecutionEvent;
    try {
      event = JSON.parse(frame.data.join('\n')) as ExecutionEvent;
    } catch {
      throw new Error('GoldenHoop sent invalid execution event data');
    }
    const next = this.cursor + 1;
    if (event?.execution_id !== this.executionId || event.sequence !== next || frame.id !== `${this.executionId}:${next}`) {
      throw new Error('GoldenHoop execution event identity or sequence mismatch');
    }
    this.cursor = next;
    if (event.kind === 'output_truncated') throw new Error('GoldenHoop command output was truncated');
    if (event.kind === 'stdout' || event.kind === 'stderr') {
      if (event.data?.encoding !== 'base64') throw new Error('GoldenHoop sent an unsupported output encoding');
      const buffer = decodeBase64(event.data.data, MAX_OUTPUT_BYTES - this.bytes);
      this.bytes += buffer.length;
      if (event.kind === 'stdout') {
        this.append(this.stdout, this.stdoutDecoder.write(buffer), this.options.onStdout);
      } else {
        this.append(this.stderr, this.stderrDecoder.write(buffer), this.options.onStderr);
      }
    }
    if (event.kind !== 'completed') return undefined;

    const result = event.data as unknown as Execution | null;
    if (result?.id !== this.executionId || result.sandbox_id !== this.sandboxId || result.cleanup !== 'complete') {
      throw new Error('GoldenHoop completion did not confirm the execution and its cleanup');
    }
    if (result.output_truncated !== false) throw new Error('GoldenHoop command output was truncated or unconfirmed');
    if (result.state === 'timed_out') throw new Error(`GoldenHoop execution ${this.executionId} timed out`);
    if (result.state === 'cancelled') throw new Error(`GoldenHoop execution ${this.executionId} was cancelled`);
    const exitCode = result.exit_code;
    if (exitCode === null || !Number.isInteger(exitCode) ||
        (result.state === 'succeeded' ? exitCode !== 0 : result.state !== 'failed' || exitCode === 0)) {
      throw new Error(`GoldenHoop execution ${this.executionId} did not report a confirmed command exit`);
    }
    this.append(this.stdout, this.stdoutDecoder.end(), this.options.onStdout);
    this.append(this.stderr, this.stderrDecoder.end(), this.options.onStderr);
    return {
      stdout: this.stdout.join(''),
      stderr: this.stderr.join(''),
      exitCode,
      durationMs: performance.now() - this.started,
    };
  }

  private append(output: string[], text: string, callback?: (chunk: string) => void): void {
    if (!text) return;
    output.push(text);
    callback?.(text);
  }
}
