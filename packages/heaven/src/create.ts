import { randomUUID } from 'node:crypto';
import { apiKeyOf, change, domainOf, HeavenError, organizationOf, send } from './client';
import type { HeavenConfig, Operation } from './client';
import { verified } from './watch';

interface Created {
  name: string;
  operation: Operation;
}

interface Item {
  name: string;
  operation?: Operation;
  error?: { kind: string; message: string; request_id?: string };
}

interface Batch {
  names: string[];
  answer: Promise<Item[] | undefined>;
}

// A single unit accepts ten creates at once. A larger burst can send
// several requests in parallel, and the pool can refuse any of them.
const BATCH = 10;
const pending = new Map<string, Batch>();

/** Group creates from this turn only. The API accepts the names together,
 * then each Computer has its own operation and its own result. */
export async function createComputer(config: HeavenConfig, body: Record<string, unknown>, generated: boolean): Promise<Created> {
  const alone = () => change<Created>(config, '/v1/computer/create', body, { throwBusy: true });
  // A named Computer, a copy or a create that lets Heaven pick its pool
  // has its own validation and its own refusal.
  const { name, ...fields } = body;
  if (!generated || typeof name !== 'string' || !body.pool || body.copy) return alone();
  const client = { domain: domainOf(config), apiKey: apiKeyOf(config), organization: organizationOf(config) };
  const key = JSON.stringify([client, fields]);
  let batch = pending.get(key);
  if (!batch) {
    const names: string[] = [];
    const answer = Promise.resolve().then(async () => {
      if (pending.get(key)?.names === names) pending.delete(key);
      if (names.length === 1) return;
      try {
        const computers = await together(client, { ...fields, names });
        if (computers?.length !== names.length) throw new Error('Incomplete answer to a Heaven create.');
        return computers;
      } catch (error) {
        // A whole-request refusal created nothing. Some may still fit on
        // their own. Never issue fresh requests after an ambiguous failure.
        if (error instanceof HeavenError && (error.kind === 'busy' || error.kind === 'over_capacity' || error.kind === 'conflict')) return;
        throw error;
      }
    });
    batch = { names, answer };
    pending.set(key, batch);
  }
  const index = batch.names.push(name) - 1;
  if (batch.names.length === BATCH) pending.delete(key);

  const results = await batch.answer;
  if (!results) return alone();
  const item = results[index];
  if (item?.name !== name) throw new Error('Heaven answered a create for a different Computer.');
  if (item.error) {
    const { kind, message, request_id } = item.error;
    throw new HeavenError(kind, message, statusOf(kind), request_id);
  }
  if (!item.operation) throw new Error('Heaven returned no operation for the created Computer.');
  return { name: item.name, operation: item.operation };
}

// A stream starts with the same durable receipt as a JSON response.
// Some servers also confirm when each Computer is running.
async function together(config: HeavenConfig, body: Record<string, unknown>): Promise<Item[]> {
  const stop = new AbortController();
  const response = await send(config, 'POST', '/v1/computer/create', {
    body, requestId: randomUUID(), throwBusy: true, signal: stop.signal,
    headers: { Accept: 'application/x-ndjson' },
  });
  if (!response.headers.get('Content-Type')?.startsWith('application/x-ndjson')) {
    return (await response.json() as { data: { computers: Item[] } }).data.computers;
  }
  if (!response.body) throw new Error('Heaven returned no create receipt.');
  const stream = frames(response.body, stop);
  const first = await stream.next();
  if (first.done || first.value.event !== 'accepted' || !Array.isArray(first.value.data?.computers)) {
    await stream.return(undefined);
    throw new Error('Heaven ended the stream before its create receipt.');
  }
  const { computers } = first.value.data;
  // The normal list watcher follows every accepted name even if the
  // stream breaks, ends early or never confirms a name.
  void follow(config, computers, stream).catch(() => {});
  return computers;
}

type Frame =
  | { event: 'accepted'; data: { computers: Item[] } }
  | { event: 'operation'; data: { operation: Operation; running?: string } }
  | { event: 'pending' | 'complete' };

async function follow(config: HeavenConfig, computers: Item[], stream: AsyncGenerator<Frame>): Promise<void> {
  const names = new Map<string, string>();
  for (const item of computers) {
    if (item?.operation) names.set(item.operation.id, item.name);
  }
  if (!names.size) {
    await stream.return(undefined);
    return;
  }
  for await (const frame of stream) {
    if (frame.event !== 'operation') break;
    const id = frame.data.operation.id;
    const name = names.get(id);
    if (name && frame.data.running === name && frame.data.operation.state === 'complete' &&
        frame.data.operation.kind === 'create') {
      verified(config, name, id);
    }
    names.delete(id);
    if (!names.size) break;
  }
}

async function* frames(body: ReadableStream<Uint8Array>, stop: AbortController): AsyncGenerator<Frame> {
  // Heaven follows accepted operations for 25 seconds. Bound both wait
  // and unfinished line if a proxy stops forwarding a valid response.
  const timer = setTimeout(() => stop.abort(), 30_000);
  timer.unref?.();
  const decoder = new TextDecoder();
  const limit = 1024 * 1024;
  let pending = '';
  try {
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      pending += decoder.decode(chunk, { stream: true });
      for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
        if (end > limit) throw new Error('Oversized Heaven create frame.');
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        if (line) yield JSON.parse(line) as Frame;
      }
      if (pending.length > limit) throw new Error('Oversized Heaven create frame.');
    }
  } finally {
    clearTimeout(timer);
  }
}

// Individual errors in a successful response carry the API's kind.
function statusOf(kind: string): number {
  switch (kind) {
    case 'unauthenticated': return 401;
    case 'denied': return 403;
    case 'payment_required': return 402;
    case 'not_found': return 404;
    case 'invalid': return 400;
    case 'conflict': case 'over_capacity': return 409;
    case 'busy': case 'rate_limited': return 429;
    default: return 503;
  }
}
