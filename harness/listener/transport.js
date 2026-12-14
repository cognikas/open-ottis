// The OpenWA transport: the /events socket as an async iterable of raw frames for createListener.
// Reconnects with capped backoff and re-subscribes; the buffer is bounded by count and by bytes.
// Logs hold counts, times and reason names only: never frames, text, numbers, the key or the URL.
import { io as socketIo } from 'socket.io-client';

export const DEFAULTS = Object.freeze({
  maxBuffer: 1000, maxFrameBytes: 1024 * 1024, maxBytes: 32 * 1024 * 1024,
  baseDelayMs: 1000, maxDelayMs: 30000, stableMs: 60000, ackTimeoutMs: 15000, dropLogMs: 10000,
});
const EVENTS = ['message.received', 'message.sent'];

// only plain words from a reason or code are logged
const word = (v) => (typeof v === 'string' && /^[A-Za-z0-9 _.:-]{1,40}$/.test(v) ? v : 'other');
const codeWord = (v) => (typeof v === 'string' && /^[A-Za-z_-]{1,40}$/.test(v) ? v : 'other');

const realSleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) { resolve(); return; }
  const t = setTimeout(done, ms);
  signal?.addEventListener('abort', done, { once: true });
  function done() { clearTimeout(t); signal?.removeEventListener('abort', done); resolve(); }
});

/**
 * @param opts {{url: string, sessionId: string, apiKey: () => string, io?: Function, signal?: AbortSignal,
 *   log?: (line: object) => void, maxBuffer?: number, maxFrameBytes?: number, maxBytes?: number,
 *   baseDelayMs?: number, maxDelayMs?: number, stableMs?: number, ackTimeoutMs?: number, dropLogMs?: number,
 *   sleep?: (ms: number, signal?: AbortSignal) => Promise<void>, now?: () => Date,
 *   onGap?: (gap: {from: Date, to: Date, ms: number}) => unknown}}
 * @returns {{[Symbol.asyncIterator]: Function, stats: () => object, stop: () => void}}
 */
export function createFrameSource({
  url, sessionId, apiKey, io = socketIo, signal, log = () => {},
  maxBuffer = DEFAULTS.maxBuffer, maxFrameBytes = DEFAULTS.maxFrameBytes, maxBytes = DEFAULTS.maxBytes,
  baseDelayMs = DEFAULTS.baseDelayMs, maxDelayMs = DEFAULTS.maxDelayMs, stableMs = DEFAULTS.stableMs,
  ackTimeoutMs = DEFAULTS.ackTimeoutMs, dropLogMs = DEFAULTS.dropLogMs,
  sleep = realSleep, now = () => new Date(), onGap,
}) {
  const given = String(url);
  let cut = given.length;
  while (cut > 0 && given[cut - 1] === '/') cut -= 1;
  const base = given.slice(0, cut);
  const stopper = new AbortController();
  const stats = { received: 0, dropped: 0, oversized: 0, connects: 0, reconnects: 0, gaps: 0 };
  const buffer = [];
  let bufferBytes = 0;
  let waiter = null;
  let started = false;
  let ended = false;
  let socket = null;
  let lastAliveAt = null;
  let gapFrom = null;
  let subscribedOnce = false;
  let lastDropLog = null;

  const say = (line) => { try { log(line); } catch { /* a broken log never stops the socket */ } };
  const wake = () => { const w = waiter; waiter = null; w?.(); };
  const end = () => { ended = true; wake(); };

  function noteDrop() {
    const t = now().getTime();
    if (lastDropLog !== null && t - lastDropLog < dropLogMs) return;
    lastDropLog = t;
    say({ ev: 'frames-dropped', dropped: stats.dropped, oversized: stats.oversized });
  }

  function push(frame) {
    stats.received += 1;
    let size;
    try { size = JSON.stringify(frame).length; } catch { size = Infinity; }
    if (size > maxFrameBytes) { stats.oversized += 1; noteDrop(); return; }
    while (buffer.length && (buffer.length >= maxBuffer || bufferBytes + size > maxBytes)) {
      bufferBytes -= buffer.shift().size;
      stats.dropped += 1;
      noteDrop();
    }
    buffer.push({ frame, size });
    bufferBytes += size;
    wake();
  }

  function stop() {
    if (stopper.signal.aborted) return;
    stopper.abort();
    try { socket?.close(); } catch { /* already closed */ }
    socket = null;
    buffer.length = 0;
    bufferBytes = 0;
    end();
  }
  if (signal) { if (signal.aborted) stopper.abort(); else signal.addEventListener('abort', stop, { once: true }); }

  function fireGap(from, to) {
    const ms = to.getTime() - from.getTime();
    stats.gaps += 1;
    say({ ev: 'gap', from: from.toISOString(), to: to.toISOString(), ms });
    // Hook: catching up on messages missed in this gap is a later step.
    Promise.resolve().then(() => onGap?.({ from, to, ms })).catch(() => say({ ev: 'gap-hook-failed' }));
  }

  // One connection: resolves with why it ended, plus how long it stayed up.
  function attempt() {
    return new Promise((resolve) => {
      let settled = false;
      let s = null;
      let ackTimer = null;
      let upSince = null;
      const onAbort = () => finish({ kind: 'stop' });
      function finish(why) {
        if (settled) return;
        settled = true;
        clearTimeout(ackTimer);
        stopper.signal.removeEventListener('abort', onAbort);
        try { s?.removeAllListeners?.(); } catch { /* nothing to remove */ }
        resolve({ ...why, stable: upSince !== null && now().getTime() - upSince >= stableMs });
      }
      stopper.signal.addEventListener('abort', onAbort, { once: true });
      try {
        s = io(`${base}/events`, { auth: { apiKey: apiKey() }, transports: ['websocket'], reconnection: false });
      } catch {
        finish({ kind: 'connect-error', reason: 'setup' });
        return;
      }
      socket = s;
      const live = () => s === socket && !settled;
      s.on('connect', () => {
        if (!live()) return;
        upSince = now().getTime();
        lastAliveAt = now();
        stats.connects += 1;
        if (stats.connects > 1) stats.reconnects += 1;
        say({ ev: 'connected' });
        ackTimer = setTimeout(() => finish({ kind: 'connect-error', reason: 'no-ack' }), ackTimeoutMs);
        ackTimer.unref?.();
        s.emit('message', { type: 'subscribe', sessionId, events: EVENTS, requestId: `sub-${now().getTime()}` });
      });
      s.on('message', (frame) => {
        if (!live() || !frame || typeof frame !== 'object') return;
        lastAliveAt = now();
        if (frame.type === 'event') push(frame);
        else if (frame.type === 'subscribed') {
          clearTimeout(ackTimer);
          say({ ev: 'subscribed' });
          if (subscribedOnce && gapFrom) fireGap(gapFrom, now());
          gapFrom = null;
          subscribedOnce = true;
        } else if (frame.type === 'error') say({ ev: 'gateway-error', code: codeWord(String(frame.code ?? '')) });
      });
      s.on('disconnect', (reason) => { if (live()) finish({ kind: 'disconnect', reason: word(reason) }); });
      s.on('connect_error', (err) => { if (live()) finish({ kind: 'connect-error', reason: word(err?.name ?? 'Error') }); });
    });
  }

  async function connectLoop() {
    let failures = 0;
    while (!stopper.signal.aborted) {
      const why = await attempt();
      try { socket?.close(); } catch { /* already closed */ }
      socket = null;
      if (why.kind === 'stop' || stopper.signal.aborted) break;
      // the window starts at the last sign of life: the loss is noticed late
      if (subscribedOnce && !gapFrom && lastAliveAt) gapFrom = lastAliveAt;
      if (why.stable) failures = 0;
      say({ ev: why.kind === 'disconnect' ? 'disconnected' : 'connect-failed', reason: why.reason });
      const ms = Math.max(1, Math.min(maxDelayMs, baseDelayMs * 2 ** failures));
      failures += 1;
      say({ ev: 'reconnect-wait', attempt: failures, ms });
      await sleep(ms, stopper.signal);
    }
    say({ ev: 'stopped', ...stats });
    end();
  }

  async function* frames() {
    if (started) throw new Error('the frame source can be iterated once');
    started = true;
    connectLoop().catch((err) => { say({ ev: 'transport-error', name: word(err?.name) }); end(); });
    try {
      while (!stopper.signal.aborted) {
        if (buffer.length) { const e = buffer.shift(); bufferBytes -= e.size; yield e.frame; continue; }
        if (ended) return;
        await new Promise((r) => { waiter = r; });
      }
    } finally {
      stop();
    }
  }

  return { [Symbol.asyncIterator]: frames, stats: () => ({ ...stats, buffered: buffer.length, bufferBytes }), stop };
}
