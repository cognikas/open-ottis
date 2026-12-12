// The loaded policy: loaded at start, reloaded when policy_meta's version changes (polled every 10 s), and fail
// closed: a failed load makes the policy unavailable (actions refused, last snapshot kept for reads) and raises
// tools.policy-unavailable once per outage.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createPolicyHolder, POLICY_POLL_MS } from '../../tools/policy.ts';
import { fakeDb } from './helpers.js';

function setup({ n = 1, fail = false, stored = () => true } = {}) {
  const f = fakeDb();
  if (n !== null) f.docs('policy_meta').push({ _id: 'version', n, at: '2026-12-09T15:00:00.000Z', by: { kind: 'seed' } });
  const alerts = [];
  const loads = [];
  const ctl = { fail, next: 1, duringLoad: null };
  const load = async () => {
    loads.push(Date.now());
    if (ctl.fail) throw new Error('loadPolicy: rule "rule:fake" is invalid');
    const snapshot = { ruleset: { version: `fake-${ctl.next}`, rules: [] }, directory: { n: ctl.next } };
    ctl.duringLoad?.();
    return snapshot;
  };
  const raise = async (type, ids) => {
    const ok = stored();
    if (ok) alerts.push({ type, ids });
    return ok;
  };
  const holder = createPolicyHolder({ db: () => f.db, raise, load });
  const setVersion = (v) => (f.docs('policy_meta')[0].n = v);
  return { f, holder, alerts, loads, ctl, setVersion };
}

const quiet = async (fn) => {
  const err = console.error;
  const lines = [];
  console.error = (line) => lines.push(String(line));
  try {
    await fn();
  } finally {
    console.error = err;
  }
  return lines;
};

describe('policy load and reload', () => {
  test('loads at start; polls every 10 s; reloads only when the version changes', async () => {
    assert.equal(POLICY_POLL_MS, 10_000);
    const { holder, loads, ctl, setVersion } = setup();
    assert.equal(holder.state().ok, false, 'nothing before start');
    await holder.start();
    assert.equal(holder.state().ok, true);
    assert.equal(holder.state().version, 1);
    assert.equal(holder.state().snapshot.ruleset.version, 'fake-1');
    await holder.poll();
    await holder.poll();
    assert.equal(loads.length, 1, 'the same version is not loaded again');
    ctl.next = 2;
    setVersion(2);
    await holder.poll();
    assert.equal(loads.length, 2);
    assert.equal(holder.state().version, 2);
    assert.equal(holder.state().snapshot.ruleset.version, 'fake-2');
  });

  test('one refresh at a time: polls that overlap share it', async () => {
    const { holder, loads } = setup();
    await Promise.all([holder.start(), holder.poll(), holder.poll()]);
    assert.equal(loads.length, 1);
  });

  test('no version document yet (a fresh database): the policy still loads, as version null', async () => {
    const { holder } = setup({ n: null });
    await holder.start();
    assert.equal(holder.state().ok, true);
    assert.equal(holder.state().version, null);
  });
});

describe('an apply that lands during a load', () => {
  test('the half-old load is dropped: the last good snapshot stays, and the next poll loads the new version', async () => {
    const { holder, loads, ctl, setVersion, alerts } = setup();
    await holder.start();
    const good = holder.state().snapshot;
    ctl.next = 2;
    setVersion(2);
    ctl.duringLoad = () => {
      ctl.duringLoad = null;
      ctl.next = 3;
      setVersion(3);
    };
    await holder.poll();
    assert.equal(loads.length, 2);
    assert.equal(holder.state().snapshot, good, 'not the load that raced the apply');
    assert.equal(holder.state().version, 1);
    assert.equal(holder.state().ok, true, 'the last good policy still answers until the next poll');
    await holder.poll();
    assert.equal(loads.length, 3);
    assert.equal(holder.state().version, 3);
    assert.equal(holder.state().snapshot.ruleset.version, 'fake-3');
    assert.deepEqual(alerts, [], 'not an outage');
  });

  test('at start: no snapshot is taken from a raced load; the next poll loads', async () => {
    const { holder, ctl, setVersion } = setup();
    ctl.duringLoad = () => {
      ctl.duringLoad = null;
      setVersion(2);
    };
    await holder.start();
    assert.equal(holder.state().ok, false);
    assert.equal(holder.state().snapshot, null);
    await holder.poll();
    assert.equal(holder.state().ok, true);
    assert.equal(holder.state().version, 2);
  });
});

describe('fail closed', () => {
  test('a load that fails at start: unavailable, no snapshot, one alert; recovers on a later poll', async () => {
    const { holder, alerts, ctl } = setup({ fail: true });
    const lines = await quiet(async () => {
      await holder.start();
      await holder.poll();
      await holder.poll();
    });
    assert.equal(holder.state().ok, false);
    assert.equal(holder.state().snapshot, null);
    assert.deepEqual(alerts, [{ type: 'tools.policy-unavailable', ids: { code: 'load' } }], 'once per outage');
    assert.equal(lines.length, 1);
    assert.ok(!lines[0].includes('rule:fake'), 'the error message (which can quote ids) is never logged');
    ctl.fail = false;
    await holder.poll();
    assert.equal(holder.state().ok, true, 'reloaded while unavailable, even with the same version');
  });

  test('a reload that fails after a change keeps the last good snapshot for reads, refuses actions, alerts again after a recovery', async () => {
    const { holder, alerts, ctl, setVersion } = setup();
    await holder.start();
    const good = holder.state().snapshot;
    ctl.fail = true;
    setVersion(2);
    await quiet(() => holder.poll());
    assert.equal(holder.state().ok, false);
    assert.equal(holder.state().snapshot, good, 'reads keep the last good policy');
    assert.equal(holder.state().version, 1);
    ctl.fail = false;
    await holder.poll();
    assert.equal(holder.state().ok, true);
    assert.equal(holder.state().version, 2);
    ctl.fail = true;
    setVersion(3);
    await quiet(() => holder.poll());
    assert.equal(alerts.length, 2, 'a second outage, a second alert');
  });

  test('a version read that fails (Mongo down, or a bad version document) is unavailable too', async () => {
    const { f, holder, alerts } = setup();
    await holder.start();
    f.state.down = true;
    await quiet(() => holder.poll());
    assert.equal(holder.state().ok, false);
    assert.deepEqual(alerts, [{ type: 'tools.policy-unavailable', ids: { code: 'version' } }]);
    f.state.down = false;
    await holder.poll();
    assert.equal(holder.state().ok, true);
    f.docs('policy_meta')[0].n = 'two';
    await quiet(() => holder.poll());
    assert.equal(holder.state().ok, false);
  });

  test('an alert that cannot be stored is raised again on the next poll, then not again', async () => {
    const tries = [false, false, true];
    const { holder, alerts } = setup({ fail: true, stored: () => tries.shift() ?? true });
    await quiet(async () => {
      await holder.start();
      assert.equal(alerts.length, 0);
      await holder.poll();
      assert.equal(alerts.length, 0);
      await holder.poll();
      await holder.poll();
      await holder.poll();
    });
    assert.deepEqual(alerts, [{ type: 'tools.policy-unavailable', ids: { code: 'load' } }]);
  });

  test('a raise that throws does not break the holder', async () => {
    const f = fakeDb();
    const holder = createPolicyHolder({ db: () => f.db, raise: async () => { throw new Error('fake'); }, load: async () => { throw new Error('fake'); } });
    await quiet(() => holder.start());
    assert.equal(holder.state().ok, false);
  });
});
