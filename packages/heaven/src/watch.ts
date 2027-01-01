import { apiKeyOf, call, domainOf, HeavenError, organizationOf, sleep } from './client';
import type { HeavenConfig } from './client';

/** A Computer as a list names it (`GET /v1/computer/`). */
export interface ListedComputer {
  id: string;
  name: string;
  state: string;
  state_message?: string;
  pool?: string;
  url?: string;
  ssh_dest?: string;
  image?: string;
  tags?: string[];
  created_at?: string;
  size?: { vcpus?: number; memory_mib?: number; disk_bytes?: number };
}

interface ListPage {
  computers: ListedComputer[] | null;
  next?: string;
}

/** Every Computer a list's filters match, a page at a time. */
export async function listComputers(config: HeavenConfig, filters: Record<string, string | undefined>): Promise<ListedComputer[]> {
  const found: ListedComputer[] = [];
  let after: string | undefined;
  do {
    const page = await call<ListPage>(config, 'GET', '/v1/computer/', {
      query: { ...filters, organization: organizationOf(config), limit: 1000, after },
    });
    found.push(...(page.computers ?? []));
    after = page.next;
  } while (after);
  return found;
}

/** States a new Computer does not leave by itself. */
const FAILED = new Set(['failed', 'image_failed']);

/** How long after one read of the starting Computers the next begins. */
const TICK_MS = 100;

/** Reads in a row a Computer may be missing from before it is taken as deleted. */
const MISSING_READS = 20;

interface Waiter {
  operation?: string;
  resolve: () => void;
  reject: (error: Error) => void;
  deadline: number;
  missing: number;
}

/**
 * Tells when new Computers are running. One loop per credential reads the
 * Computers still starting in one list request, however many there are, so
 * a burst of creates costs the same few requests a second as one create
 * and stays inside Heaven's request rate.
 */
class Watcher {
  private waiters = new Map<string, Waiter>();
  private looping = false;

  constructor(private readonly config: HeavenConfig, private readonly prefix: string) {}

  verified(name: string, operation: string): void {
    const waiter = this.waiters.get(name);
    if (!waiter || !operation || waiter.operation !== operation || Date.now() >= waiter.deadline) return;
    this.waiters.delete(name);
    waiter.resolve();
  }

  wait(name: string, timeoutMs: number, operation?: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.waiters.set(name, { resolve, reject, operation, deadline: Date.now() + timeoutMs, missing: 0 });
      if (!this.looping) void this.loop();
    });
  }

  /** The names waited for, as the fewest list requests: one for every generated name, one for each other. */
  private patterns(): string[] {
    const patterns = new Set<string>();
    for (const name of this.waiters.keys()) patterns.add(name.startsWith(this.prefix) ? `${this.prefix}*` : name);
    return [...patterns];
  }

  private async loop(): Promise<void> {
    this.looping = true;
    try {
      while (this.waiters.size > 0) {
        let listed: Map<string, ListedComputer> | undefined;
        try {
          const pages = await Promise.all(this.patterns().map(pattern => listComputers(this.config, { pattern })));
          listed = new Map(pages.flat().map(computer => [computer.name, computer]));
        } catch (error) {
          // A refusal that will not change (a bad key, no access) ends every wait; anything else is read again.
          if (error instanceof HeavenError && [400, 401, 403].includes(error.status)) {
            this.settle(() => error, () => true);
            return;
          }
        }
        if (listed) this.read(listed);
        this.settle(name => new Error(`Heaven Computer ${name} was not running within its create timeout.`), waiter => Date.now() >= waiter.deadline);
        if (this.waiters.size > 0) await sleep(TICK_MS);
      }
    } finally {
      this.looping = false;
    }
  }

  private read(listed: Map<string, ListedComputer>): void {
    for (const [name, waiter] of this.waiters) {
      const computer = listed.get(name);
      if (!computer) {
        waiter.missing += 1;
        if (waiter.missing >= MISSING_READS) {
          this.waiters.delete(name);
          waiter.reject(new Error(`Heaven Computer ${name} was deleted before it was running.`));
        }
        continue;
      }
      waiter.missing = 0;
      if (computer.state === 'running') {
        this.waiters.delete(name);
        waiter.resolve();
      } else if (FAILED.has(computer.state)) {
        this.waiters.delete(name);
        waiter.reject(new Error(`Heaven Computer ${name} did not start (${computer.state})${computer.state_message ? `: ${computer.state_message}` : '.'}`));
      }
    }
  }

  private settle(error: (name: string) => Error, when: (waiter: Waiter) => boolean): void {
    for (const [name, waiter] of this.waiters) {
      if (!when(waiter)) continue;
      this.waiters.delete(name);
      waiter.reject(error(name));
    }
  }
}

const watchers = new Map<string, Watcher>();

function watcherKey(config: HeavenConfig): string {
  return `${domainOf(config)}\n${apiKeyOf(config)}\n${organizationOf(config) ?? ''}`;
}

/** The prefix of the names this process generates, so one list request reads all of them. */
export const NAME_PREFIX = `csdk-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}-`;

/** Resolves once the Computer is running; rejects if it fails, is deleted or `timeoutMs` passes. */
export function running(config: HeavenConfig, name: string, timeoutMs: number, operation?: string): Promise<void> {
  const key = watcherKey(config);
  let watcher = watchers.get(key);
  if (!watcher) {
    watcher = new Watcher(config, NAME_PREFIX);
    watchers.set(key, watcher);
  }
  return watcher.wait(name, timeoutMs, operation);
}

/** A create stream confirmed this name running. Ignore late events for a different create. */
export function verified(config: HeavenConfig, name: string, operation: string): void {
  watchers.get(watcherKey(config))?.verified(name, operation);
}
