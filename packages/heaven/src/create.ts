import { apiKeyOf, change, domainOf, HeavenError } from './client';
import type { HeavenConfig, Operation } from './client';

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
  const client = { domain: domainOf(config), apiKey: apiKeyOf(config) };
  const key = JSON.stringify([client, fields]);
  let batch = pending.get(key);
  if (!batch) {
    const names: string[] = [];
    const answer = Promise.resolve().then(async () => {
      if (pending.get(key)?.names === names) pending.delete(key);
      if (names.length === 1) return;
      try {
        const result = await change<{ computers: Item[] }>(client, '/v1/computer/create', { ...fields, names }, { throwBusy: true });
        if (result.computers?.length !== names.length) throw new Error('Incomplete answer to a Heaven create.');
        return result.computers;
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
