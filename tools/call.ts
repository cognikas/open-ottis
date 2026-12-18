// POST /tools/v1/call (docs/phase-2b.md §4.4, §5.2, §5.7): one model tool call, through named steps in §5.2's order after the token step:
//   envelope  {event_id, tool_use_id, name, input}; an unknown name is `unknown-tool`
//   event     a known, recent event within its caps (`no-event` otherwise); a repeated (event_id, tool_use_id)
//             gets its first result back, before any cap is counted and without running again
//   schema    the input against the tool's schema (ajv, strict): `invalid-input`
//   policy    fail closed: an action while the policy is unavailable is `unavailable` (reads and no_action go on)
//   handler   the tool itself; one not built is `unavailable`
// Every call past the token is audited once, without text; if that entry cannot be written after a handler ran,
// tools.audit-failed is raised. A step that throws is `unavailable`: never a stack trace.
//
// For handlers: ctx.event is a KnownEvent (tools/events/model.ts). Act and end calls hold a claim (a row in
// ottistools_actions, inserted before the handler runs); a handler stores its fields with updateClaim before it
// sends, and never writes `result` (runCall settles it). A send that went out sets status 'sent', chatId, sentKeys
// and sentAt on the claim; intake reads exactly these. A drafted one (shadow mode) sets status 'drafted' and no keys.
// Reads are counted, not claimed (addSeen, isSeen).
// Events the tools insert go through insertToolEvent, sealed. A handler that throws after it may have acted gets
// `unavailable`, kept on the claim (docs/phase-2b.md §5.2).
import type { RaiseAlert } from './alerts.ts';
import type { AuditWriter, CallStep } from './audit.ts';
import { EVENT_ID, inputHash, TOOL_USE_ID } from './audit.ts';
import { isToolName, TOOL_KINDS } from './defs/index.ts';
import type { ToolName } from './defs/index.ts';
import { checkInput, toolsAjv } from './defs/validate.ts';
import { toolError, DEFAULT_MESSAGES } from './errors.ts';
import type { ToolErrorCode, ToolResult } from './errors.ts';
import type { LoadedPolicy, PolicyHolder, PolicyState } from './policy.ts';
import type { ToolsCaller } from './tokens.ts';
import type { KnownEvent } from './events/model.ts';

/** What the event check is given (tools/events/calls.ts). */
export interface EventCheckInput {
  eventId: string;
  toolUseId: string;
  tool: ToolName;
  /** read, act or end (TOOL_KINDS): which cap the call counts against. */
  kind: 'read' | 'act' | 'end';
  caller: ToolsCaller;
  now: Date;
}

/** The actor as the audit keeps it: kinds and ids, never names or text. */
export interface AuditActor {
  kind: string;
  id: string | null;
  trust: string;
}

export type EventCheck =
  | { ok: true; event: KnownEvent; actor?: AuditActor }
  /** A repeated (event_id, tool_use_id): its first result, returned as is (no cap counted); `drafted` when that was a draft. */
  | { ok: true; replay: ToolResult; actor?: AuditActor; drafted?: boolean }
  | { ok: false; code: ToolErrorCode; message?: string };

/** Step 2 of 5.2. */
export interface EventHooks {
  /** A known, recent event for this call, within its caps; else the refusal. */
  check(input: EventCheckInput): Promise<EventCheck>;
  /** An input that failed the schema under a known event. A result replaces `invalid-input`. */
  inputError?(input: EventCheckInput & { event: KnownEvent }): Promise<ToolResult | null>;
  /** The result a call that passed the event step ended with (never a replay or a broken envelope), kept on its claim with `drafted`. A failure is logged, not answered. */
  settle?(input: EventCheckInput & { event: KnownEvent }, result: ToolResult, drafted: boolean): Promise<void>;
}

/** Without the event hooks: no event is known, so every call is `no-event`. */
export const NO_EVENTS: EventHooks = Object.freeze({ check: async (): Promise<EventCheck> => ({ ok: false, code: 'no-event' }) });

export interface HandlerContext {
  tool: ToolName;
  input: Record<string, unknown>;
  event: KnownEvent;
  actor: AuditActor | null;
  caller: ToolsCaller;
  eventId: string;
  toolUseId: string;
  now: Date;
  /** The policy as the policy step read it: for reads while it is unavailable, the last good one (or null). */
  policy: LoadedPolicy | null;
  policyOk: boolean;
}

/** The parts of the audit entry only a handler knows (5.8). Ids and codes only. */
export interface HandlerAudit {
  actor?: AuditActor | null;
  verdict?: 'allow' | 'deny' | 'ask' | null;
  ruleId?: string | null;
  obligations?: string[];
  targetChatId?: string | null;
  messageIds?: string[];
  /** Shadow mode: the call's own send was drafted, not sent (its audit outcome is `drafted`). */
  drafted?: boolean;
}

export interface HandlerOutcome {
  result: ToolResult;
  audit?: HandlerAudit;
}

export type ToolHandler = (ctx: HandlerContext) => Promise<HandlerOutcome>;
export type ToolHandlers = Partial<Record<ToolName, ToolHandler>>;

export interface CallDeps {
  events: EventHooks;
  handlers: ToolHandlers;
  policy: PolicyHolder;
  audit: AuditWriter;
  raise: RaiseAlert;
  /** The audit's input-hash key, read when a call is audited. */
  hashKey: () => string;
  now: () => Date;
}

/** The HTTP answer: 200 with a tool result for anything that reached a tool, 400 for a broken envelope. */
export type CallAnswer = { status: 200; body: ToolResult } | { status: 400; body: { error: 'bad-request'; message: string } };

const envelopeAjv = toolsAjv();
const checkEnvelope = envelopeAjv.compile({
  type: 'object',
  additionalProperties: false,
  required: ['event_id', 'tool_use_id', 'name', 'input'],
  properties: {
    event_id: { type: 'string', maxLength: 30, pattern: EVENT_ID },
    tool_use_id: { type: 'string', maxLength: 100, pattern: TOOL_USE_ID },
    name: { type: 'string', maxLength: 64 },
    input: {},
  },
});

interface Ctx {
  caller: ToolsCaller;
  at: Date;
  eventId: string | null;
  toolUseId: string | null;
  tool: ToolName | null;
  input: unknown;
  /** The known event, once the event step passed (never for a replay). */
  event: KnownEvent | null;
  actor: AuditActor | null;
  audit: HandlerAudit;
  /** Read once, by the policy step. */
  policy: PolicyState | null;
  replay: boolean;
  /** True from the moment a handler is called: it may have acted, even if it threw. */
  handlerRan: boolean;
}

type StepEnd = { end: CallAnswer; error: ToolErrorCode | 'bad-request' | null };
type Step = (ctx: Ctx, deps: CallDeps) => Promise<StepEnd | null>;

const ended = (result: ToolResult): StepEnd => ({ end: { status: 200, body: result }, error: result.is_error ? result.content.error : null });

const eventInput = (ctx: Ctx): EventCheckInput => ({
  eventId: ctx.eventId as string,
  toolUseId: ctx.toolUseId as string,
  tool: ctx.tool as ToolName,
  kind: TOOL_KINDS[ctx.tool as ToolName],
  caller: ctx.caller,
  now: ctx.at,
});

/** The steps after the token, in order; each either ends the call or lets the next one run. */
export const STEPS: readonly (readonly [Exclude<CallStep, 'token'>, Step])[] = Object.freeze([
  [
    'envelope',
    async (ctx) => {
      const body = ctx.input as Record<string, unknown> | undefined;
      if (!checkEnvelope(body)) return { end: { status: 400, body: { error: 'bad-request', message: 'The call must be {event_id, tool_use_id, name, input}.' } }, error: 'bad-request' };
      const b = body as { event_id: string; tool_use_id: string; name: string; input: unknown };
      ctx.eventId = b.event_id;
      ctx.toolUseId = b.tool_use_id;
      ctx.input = b.input;
      if (!isToolName(b.name)) return ended(toolError('unknown-tool'));
      ctx.tool = b.name;
      return null;
    },
  ],
  [
    'event',
    async (ctx, deps) => {
      const r = await deps.events.check(eventInput(ctx));
      if (!r.ok) return ended(toolError(r.code, r.message ?? DEFAULT_MESSAGES[r.code]));
      if ('replay' in r) {
        ctx.replay = true;
        ctx.actor = r.actor ?? null;
        if (r.drafted) ctx.audit = { drafted: true };
        return { end: { status: 200, body: r.replay }, error: null };
      }
      ctx.event = r.event;
      ctx.actor = r.actor ?? null;
      return null;
    },
  ],
  [
    'schema',
    async (ctx, deps) => {
      const r = checkInput(ctx.tool as ToolName, ctx.input);
      if (r.ok) return null;
      const replaced = deps.events.inputError && ctx.event ? await deps.events.inputError({ ...eventInput(ctx), event: ctx.event }) : null;
      return ended(replaced ?? toolError('invalid-input', `The input is invalid: ${r.message}.`));
    },
  ],
  [
    'policy',
    async (ctx, deps) => {
      const policy = (ctx.policy = deps.policy.state());
      if (TOOL_KINDS[ctx.tool as ToolName] !== 'act' || policy.ok) return null;
      return ended(toolError('unavailable', 'The policy is not loaded, so no action can run now; nothing was done.'));
    },
  ],
  [
    'handler',
    async (ctx, deps) => {
      const tool = ctx.tool as ToolName;
      const handler = deps.handlers[tool];
      if (!handler) return ended(toolError('unavailable', 'This tool is not available yet; nothing was done.'));
      if (!ctx.event) return ended(toolError('unavailable'));
      const state = ctx.policy as PolicyState;
      ctx.handlerRan = true;
      const out = await handler({
        tool,
        input: ctx.input as Record<string, unknown>,
        event: ctx.event,
        actor: ctx.actor,
        caller: ctx.caller,
        eventId: ctx.eventId as string,
        toolUseId: ctx.toolUseId as string,
        now: ctx.at,
        policy: state.snapshot,
        policyOk: state.ok,
      });
      ctx.audit = out.audit ?? {};
      return ended(out.result);
    },
  ],
]);

/** Runs one call after the token step. `body` is the parsed JSON body. Never throws. */
export async function runCall(deps: CallDeps, caller: ToolsCaller, body: unknown): Promise<CallAnswer> {
  const ctx: Ctx = { caller, at: deps.now(), eventId: null, toolUseId: null, tool: null, input: body, event: null, actor: null, audit: {}, policy: null, replay: false, handlerRan: false };
  let step: Exclude<CallStep, 'token'> = 'envelope';
  let end: StepEnd | null = null;
  for (const [name, run] of STEPS) {
    step = name;
    try {
      end = await run(ctx, deps);
    } catch (err) {
      console.error(`ottis-tools: call step ${name} failed (${err instanceof Error ? err.name : 'unknown'})`);
      // A handler that threw may have acted: the caller (and any repeat) must not read "nothing was done".
      end = ended(name === 'handler' && ctx.handlerRan ? toolError('unavailable', 'The call failed while it ran; it may have acted, so do not repeat it.') : toolError('unavailable'));
    }
    if (end) break;
  }
  if (!end) end = ended(toolError('unavailable')); // the handler step always ends a call
  // The result goes on the call's claim, so a repeat gets this very answer back.
  if (ctx.event && deps.events.settle && end.end.status === 200) {
    try {
      await deps.events.settle({ ...eventInput(ctx), event: ctx.event }, end.end.body, ctx.audit.drafted === true);
    } catch (err) {
      console.error(`ottis-tools: the call's result could not be kept (${err instanceof Error ? err.name : 'unknown'}); a repeat is told it is still running`);
    }
  }
  let hash: string | null = null;
  try {
    hash = inputHash(ctx.input, deps.hashKey());
  } catch {
    console.error('ottis-tools: the audit key could not be read; the input hash is left out');
  }
  const written = await deps.audit({
    at: ctx.at,
    type: 'tool.call',
    eventId: ctx.eventId,
    toolUseId: ctx.toolUseId,
    tool: ctx.tool,
    caller: { tokenId: caller.id, kind: caller.kind },
    actor: ctx.audit.actor ?? ctx.actor,
    verdict: ctx.audit.verdict ?? null,
    ruleId: ctx.audit.ruleId ?? null,
    obligations: ctx.audit.obligations ?? [],
    // auditOutcome's rule (audit.ts), read from end.error: a bad request's end carries no tool result.
    outcome: end.error ? 'error' : ctx.audit.drafted ? 'drafted' : 'ok',
    error: end.error,
    step,
    replay: ctx.replay,
    targetChatId: ctx.audit.targetChatId ?? null,
    messageIds: ctx.audit.messageIds ?? [],
    // The envelope's input once it parsed; a broken envelope is hashed whole.
    inputHash: hash,
  });
  // The handler may have acted with no audit entry to show for it (its claim is on record before any send).
  if (written !== 'written' && ctx.handlerRan) await deps.raise('tools.audit-failed', { tokenId: caller.id, code: ctx.tool ?? 'unknown' });
  return end.end;
}
