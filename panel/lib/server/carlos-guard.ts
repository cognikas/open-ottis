// The server-side check for the owner pages and actions (docs/phase-2b.md §7): read fresh on every
// request; anyone else is refused and audited.
// A critical action's step-up is checked after the owner check, so nobody else is asked for a
// code.
import { redirect } from 'next/navigation';
import type { CriticalAction } from './access.ts';
import { carlosGate, isCarlos, noCarlosMark } from './carlos.ts';
import { liveDb } from './db.ts';
import { ActionRefused, loadSession, requireAction, requirePage } from './guard.ts';
import type { Viewer } from './guard.ts';

/** For the talk and approvals pages: the owner user's viewer, or a redirect. */
export async function requireCarlosPage(what: string): Promise<Viewer> {
  const viewer = await requirePage(null);
  const db = await liveDb();
  if ((await carlosGate(db, viewer, { what: `page:${what}` })) === 'ok') return viewer;
  // A superadmin is told when the owner user is not set up at all.
  redirect(viewer.role === 'superadmin' && (await noCarlosMark(db)) ? '/denied?why=no-carlos' : '/denied');
}

/** For their actions: the owner user's viewer, or ActionRefused ('denied', 'step-up', 'signed-out'). */
export async function requireCarlosAction(what: string, opts: { critical?: CriticalAction } = {}): Promise<Viewer> {
  const viewer = await requireAction(null);
  const gate = await carlosGate(await liveDb(), viewer, { what: `action:${what}`, critical: opts.critical });
  if (gate !== 'ok') throw new ActionRefused(gate);
  return viewer;
}

/** For the layout and the Stop switch page: whether the viewer is the owner user now (each page and action checks again). */
export async function viewerIsCarlos(viewer: Viewer): Promise<boolean> {
  return isCarlos(await liveDb(), viewer.userId, new Date());
}

/**
 * For the denied page: true only for a superadmin when no user carries the mark; any failure:
 * false.
 */
export async function carlosSetupMissing(): Promise<boolean> {
  try {
    const loaded = await loadSession();
    return loaded?.viewer.role === 'superadmin' && loaded.viewer.twoFactorEnabled && (await noCarlosMark(await liveDb()));
  } catch {
    return false;
  }
}
