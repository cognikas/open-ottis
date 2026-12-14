// The loop runner: calls loop.next() until it is stopped or the loop halts, backing off when there is no work.

/** @typedef {{next: () => Promise<{state: string, reason?: string}>}} Steppable */

const wait = (ms, signal, sleep) => {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      signal.removeEventListener('abort', done);
      resolve();
    };
    signal.addEventListener('abort', done, { once: true });
    Promise.resolve(sleep(ms)).then(done, done);
  });
};

/**
 * @param {{loop: Steppable, sleep?: (ms: number) => Promise<unknown>, log?: (entry: object) => void, now?: () => number,
 *   signal: AbortSignal, idleMs?: number, maxIdleMs?: number, errorBackoffMs?: number, maxErrorBackoffMs?: number}} o
 * @returns {{run: () => Promise<{halted: string | null, counters: Record<string, number>}>}}
 */
export function createRunner(o) {
  const sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const log = o.log ?? (() => {});
  const now = o.now ?? Date.now;
  const { loop, signal } = o;
  const ms1 = (x, d) => Math.max(1, Number(x) || d);
  const idleMs = ms1(o.idleMs, 1000);
  const maxIdleMs = Math.max(idleMs, ms1(o.maxIdleMs, 15000));
  const errorBackoffMs = ms1(o.errorBackoffMs, 2000);
  const maxErrorBackoffMs = Math.max(errorBackoffMs, ms1(o.maxErrorBackoffMs, 60000));
  const counters = { ran: 0, idle: 0, paused: 0, errors: 0, thrown: 0 };

  async function run() {
    let idleWait = idleMs;
    let errorWait = errorBackoffMs;
    while (!signal.aborted) {
      let step;
      try {
        step = await loop.next();
      } catch {
        counters.thrown += 1;
        step = { state: 'error', reason: 'threw' };
      }
      const state = step?.state;
      if (state === 'halted') {
        const reason = typeof step.reason === 'string' ? step.reason : 'halted';
        log({ type: 'runner', state: 'halted', reason, at: new Date(now()).toISOString() });
        return { halted: reason, counters: { ...counters } };
      }
      if (state === 'ran') {
        counters.ran += 1;
        idleWait = idleMs;
        errorWait = errorBackoffMs;
        continue;
      }
      let ms;
      if (state === 'idle' || state === 'paused') {
        counters[state] += 1;
        errorWait = errorBackoffMs;
        ms = idleWait;
        idleWait = Math.min(idleWait * 2, maxIdleMs);
        if (state === 'paused') log({ type: 'runner', state, waitMs: ms });
      } else {
        counters.errors += 1;
        ms = errorWait;
        errorWait = Math.min(errorWait * 2, maxErrorBackoffMs);
        log({ type: 'runner', state: 'error', reason: typeof step?.reason === 'string' ? step.reason : 'unknown', waitMs: ms });
      }
      await wait(ms, signal, sleep);
    }
    return { halted: null, counters: { ...counters } };
  }
  return { run };
}
