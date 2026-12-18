// The model tools' handlers (docs/phase-2b.md §5.6), keyed by tool name, for the handler step of /call
// (tools/call.ts). A tool with no handler here answers `unavailable`. Each call gets the snapshot its
// policy step read (ctx.policy).
import type { Db } from 'mongodb';
import type { RaiseAlert } from '../alerts.ts';
import type { ToolHandlers } from '../call.ts';
import type { OpenWa, OpenWaMode } from '../openwa/types.ts';
import { askHandlers } from './ask.ts';
import type { BoxCaller } from './condense.ts';
import { pendingHandlers } from './pending.ts';
import { readHandlers } from './read.ts';
import { reminderHandlers } from './reminders.ts';
import { sendHandlers } from './send.ts';
import type { AskHook } from './send.ts';
import { summaryHandlers } from './summary.ts';

export interface HandlerDeps {
  db: () => Db;
  openwa: OpenWa;
    /** OTTIS_OPENWA_MODE (SendDeps.mode). */
  mode: OpenWaMode;
  raise: RaiseAlert;
    /** The hook for an `ask` verdict (ask.ts askHook); without it an ask does nothing. */
  onAsk?: AskHook;
    /** The model box client for brief and catch_up; without it they show full text. */
  box?: BoxCaller;
    /** The clock for the summaries' deliveries (tests). */
  now?: () => Date;
}

export function createHandlers(deps: HandlerDeps): ToolHandlers {
  return Object.freeze({
    ...readHandlers(deps),
    ...sendHandlers(deps),
    ...askHandlers(deps),
    ...pendingHandlers(deps),
    ...reminderHandlers(deps),
    ...summaryHandlers(deps),
  });
}
