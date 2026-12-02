import { sleep } from './client';

/** How long a refused create waits when none of this process's creates is under way to make room for it. */
const BUSY_WAIT_MS = 1000;

/**
 * Paces creates into one pool. A Heaven pool creates a limited number of
 * Computers at once (10 for each unit of its plan) and refuses one more as
 * `busy`. After a refusal the gate closes: each create that finishes lets
 * one waiting create go, which keeps the pool at its limit without knowing
 * the number and without asking again and again. It opens once none waits.
 */
export class CreateGate {
  private waiting: (() => void)[] = [];
  /** Creates the pool accepted that are not running yet. */
  private underWay = 0;
  private closed = false;

  /** Resolves when a create may be sent. */
  async turn(): Promise<void> {
    if (!this.closed) return;
    if (this.underWay === 0) {
      this.closed = false;
      return;
    }
    await new Promise<void>(resolve => this.waiting.push(resolve));
  }

  /** The pool accepted a create. */
  accepted(): void {
    this.underWay += 1;
  }

  /** An accepted create is running, or failed: the next waiting create goes. */
  finished(): void {
    this.underWay -= 1;
    const next = this.waiting.shift();
    if (next) next();
    else this.closed = false;
  }

  /** The pool refused a create as busy; resolves when it may be sent again. */
  async refused(): Promise<void> {
    this.closed = true;
    // Nothing of ours is under way, so someone else's creates fill the pool: only time makes room.
    if (this.underWay === 0) return sleep(BUSY_WAIT_MS);
    await new Promise<void>(resolve => this.waiting.unshift(resolve));
  }
}

const gates = new Map<string, CreateGate>();

/** The gate of one pool as one credential reaches it. */
export function gateOf(key: string): CreateGate {
  let gate = gates.get(key);
  if (!gate) {
    gate = new CreateGate();
    gates.set(key, gate);
  }
  return gate;
}
