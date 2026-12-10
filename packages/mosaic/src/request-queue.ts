import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';

const diagnostics = channel('mosaic:benchmark:adapter_queue');
const GRACE_MS = 1_000;

interface WaitingRequest {
  prioritize: boolean;
  proceed: (timeoutEscape: boolean) => void;
}

/** Process-shared burst smoothing; grace expiry deliberately permits overflow. */
export class RequestQueue {
  private inFlight = 0;
  private waiting: WaitingRequest[] = [];

  async acquire(limit: number, prioritize = false, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw signal.reason ?? new DOMException('This operation was aborted', 'AbortError');
    // No clocks or diagnostic event payloads on the unobserved path.
    const observed = diagnostics.hasSubscribers;
    const enqueuedAtMs = observed ? performance.now() : 0;
    const queued = this.inFlight >= limit;
    let timeoutEscape = false;
    if (!queued) {
      this.inFlight += 1;
    } else {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const entry: WaitingRequest = {
          prioritize,
          proceed: (escaped) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            const index = this.waiting.indexOf(entry);
            if (index >= 0) this.waiting.splice(index, 1);
            timeoutEscape = escaped;
            // Reserve before resolving: another caller must not take the slot
            // in the microtask gap between handoff and the waiting fetch.
            this.inFlight += 1;
            resolve();
          },
        };
        const abort = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const index = this.waiting.indexOf(entry);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(signal?.reason ?? new DOMException('This operation was aborted', 'AbortError'));
        };
        const timer = setTimeout(() => entry.proceed(true), GRACE_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.waiting.push(entry);
        signal?.addEventListener('abort', abort, { once: true });
      });
    }
    const acquiredAtMs = observed ? performance.now() : 0;
    const publish = (event: 'acquire' | 'release') => diagnostics.publish({
      event, enqueuedAtMs, acquiredAtMs,
      ...(event === 'release' ? { releasedAtMs: performance.now() } : {}),
      waitMs: acquiredAtMs - enqueuedAtMs, queued, timeoutEscape,
      inFlight: this.inFlight, limit,
    });
    const emit = (event: 'acquire' | 'release') => { if (observed) publish(event); };
    emit('acquire');
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.inFlight -= 1;
      emit('release');
      const priority = this.waiting.find((entry) => entry.prioritize);
      (priority ?? this.waiting[0])?.proceed(false);
    };
  }
}
