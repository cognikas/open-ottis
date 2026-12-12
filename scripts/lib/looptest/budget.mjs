// The box budget of the live run (docs/phase-2b.md §12): one call in flight, at most 250 loop calls,
// 30 summary calls and 45 minutes of box time; the run stops at either cap. Loop calls are counted
// at the box caller; summary calls (made by the tools service) are reserved at their worst case
// before a scenario starts; box time is the wall time of the loop's calls.
export const LIMITS = Object.freeze({ loopCalls: 250, summaryCalls: 30, boxMs: 45 * 60 * 1000 });

export function createBudget({ limits = LIMITS, now = Date.now } = {}) {
  const used = { loopCalls: 0, summaryCalls: 0, boxMs: 0 };
  let capped = false;
  let tail = Promise.resolve();

  /** Why the run must stop (a cap reached), or null. */
  const exhausted = () => {
    if (used.loopCalls >= limits.loopCalls) return 'loop-calls';
    if (used.boxMs >= limits.boxMs) return 'box-time';
    if (capped) return 'summary-calls';
    return null;
  };

  return {
    used,
    limits,
    exhausted,
    /** Reserves summary calls for a scenario; false (and nothing reserved) when it would pass the cap. */
    reserveSummary(n) {
      if (used.summaryCalls + n > limits.summaryCalls) {
        capped = true;
        return false;
      }
      used.summaryCalls += n;
      return true;
    },
    /** A tools-side catch_up or brief call reserves its worst case (10 / 15 summary calls); false when that would pass the cap. */
    summaryStart(name) {
      return this.reserveSummary(name === 'brief' ? 15 : 10);
    },
    /** The tools refused the call before any box call: the reservation is given back. */
    refundSummary(name) {
      used.summaryCalls = Math.max(0, used.summaryCalls - (name === 'brief' ? 15 : 10));
      capped = false;
    },
    summaryEnd(ms) {
      used.boxMs += ms;
    },
    /** A box caller that counts, refuses past a cap (box-budget) and runs one call at a time. */
    wrap(box) {
      return {
        status: box.status ? () => box.status() : undefined,
        call(input) {
          const run = async () => {
            if (exhausted()) return { ok: false, code: 'box-budget', reason: exhausted() };
            used.loopCalls += 1;
            const t0 = now();
            try {
              return await box.call(input);
            } finally {
              used.boxMs += now() - t0;
            }
          };
          const p = tail.then(run, run);
          tail = p.then(() => undefined, () => undefined);
          return p;
        },
      };
    },
  };
}
