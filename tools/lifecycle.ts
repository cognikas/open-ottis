// Stopping ottis-tools cleanly (docs/phase-2b.md §2): no new connections, idle sockets closed, calls in flight given up to 10 s, then the rest closed.
import type { Server } from 'node:http';

export const DRAIN_MS = 10_000;

export interface InFlight {
  /** Requests started and not yet answered or closed. */
  count(): number;
  /** Resolves when none is in flight, or after `ms`, whichever comes first. */
  settled(ms: number): Promise<void>;
}

/** Counts the server's requests in flight (from the request until its response closes). */
export function trackInFlight(server: Server): InFlight {
  let n = 0;
  const waiters = new Set<() => void>();
  server.on('request', (_req, res) => {
    n += 1;
    res.once('close', () => {
      n -= 1;
      if (n === 0) for (const w of [...waiters]) w();
    });
  });
  return {
    count: () => n,
    settled: (ms) =>
      n === 0
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(timer);
              waiters.delete(done);
              resolve();
            };
            const timer = setTimeout(done, ms);
            timer.unref();
            waiters.add(done);
          }),
  };
}

/** Stops the server: refuses new connections, closes idle ones, waits for the calls in flight (at most `ms`), then closes the rest. */
export async function stopServer(server: Server, inFlight: InFlight, ms: number = DRAIN_MS): Promise<{ cut: number }> {
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  await inFlight.settled(ms);
  const cut = inFlight.count();
  server.closeAllConnections();
  await closed;
  return { cut };
}
