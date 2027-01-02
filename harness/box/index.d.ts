// Types for harness/box (docs/phase-2b.md §8), imported as 'ottis/harness/box'; checked by tests/box/types.test.js.

export type BoxKind = 'loop' | 'loop-fallback' | 'summary';

/**
 * - box-busy: the slot stayed taken for 30 s;
 * - box-paused: 3 box faults in a row (reason 'failures') or an auth fault (reason 'auth');
 * - box-unavailable: no answer, /health failed, or the key or Mongo could not be read;
 * - box-error: the box answered with an error, or something malformed or too big;
 * - max-tokens: the turn stopped at max_tokens;
 * - too-large: over 30k tokens, or too many characters to count;
 * - invalid-request: refused here, never sent.
 */
export type BoxErrorCode = 'box-busy' | 'box-paused' | 'box-unavailable' | 'box-error' | 'max-tokens' | 'too-large' | 'invalid-request';

export interface BoxContentBlock {
  type: string;
  [field: string]: unknown;
}

export interface BoxMessage {
  role: 'user' | 'assistant';
  content: string | BoxContentBlock[];
}

export interface BoxTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

/** Everything a caller may give; any other field is refused. */
export interface BoxCallInput {
  kind: BoxKind;
  system?: string | { type: 'text'; text: string }[];
  messages: BoxMessage[];
  tools?: BoxTool[];
}

export interface BoxUsage {
  /** Uncached tokens only. */
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadInputTokens: number | null;
}

export interface BoxOk {
  ok: true;
  kind: BoxKind;
  stopReason: 'end_turn' | 'tool_use' | 'stop_sequence';
  /** As returned, thinking blocks included. */
  content: BoxContentBlock[];
  usage: BoxUsage;
  latencyMs: number;
  /** Time spent waiting for the Ottis slot. */
  waitedMs: number;
}

export interface BoxFailure {
  ok: false;
  code: BoxErrorCode;
  kind?: BoxKind;
  /** A short machine word. */
  reason?: string;
  /** The box's HTTP status, when it answered. */
  status?: number;
  /** The box's error type (e.g. invalid_request_error), never its message. */
  errorType?: string;
  usage?: BoxUsage;
  /** From count_tokens, when the whole call was counted. */
  promptTokens?: number;
  latencyMs?: number;
  /** Time spent waiting for the Ottis slot, when the call got that far. */
  waitedMs?: number;
}

export type BoxResult = BoxOk | BoxFailure;

/** The slice of a mongodb Collection the client uses. */
export interface BoxStateCollection {
  findOne(filter: object, options?: object): Promise<unknown>;
  findOneAndUpdate(filter: object, update: object, options: object): Promise<unknown>;
  updateOne(filter: object, update: object, options?: object): Promise<unknown>;
}

export type BoxAlertType = 'box.paused' | 'box.resumed';

/** One log line; never the key, an address, the prompt or the answer. */
export type BoxLogEntry = Record<string, string | number | boolean | Record<string, number>>;

/** Production options only. The addresses and the key file come from process.env. */
export interface BoxClientOptions {
  /** The box_state collection (as ottis_loop or ottis_tools). */
  boxState: BoxStateCollection;
  /** box.paused (critical) and box.resumed (info). */
  raiseAlert: (type: BoxAlertType, ids: Record<string, string | number>) => unknown;
  /** Who holds the slot: a short lowercase name, such as 'loop' or 'tools'. */
  holder: string;
  log?: (entry: BoxLogEntry) => void;
}

export interface BoxHealth {
  paused: boolean;
  /** Box faults in a row. */
  failures: number;
  /** Why it is paused; null when it is not. */
  cause: 'failures' | 'auth' | null;
}

export interface BoxClient {
  /** One call: never throws. */
  call(input: BoxCallInput): Promise<BoxResult>;
  /** While paused: one probe; a good one resumes. null: unknown. */
  probe(): Promise<{ paused: boolean | null }>;
  /** The shared health record; null when Mongo does not answer. A pause seen here starts the probe timer. */
  status(): Promise<BoxHealth | null>;
  /** Stops the probe timer. */
  close(): void;
}

/**
 * Throws BoxConfigError on a bad setup (the message names the variable, never its value), TypeError on bad or test-only options.
 */
export function createBoxClient(options: BoxClientOptions): BoxClient;

export class BoxConfigError extends Error {}

export const BOX_KINDS: readonly BoxKind[];
export const BOX_ERROR_CODES: readonly BoxErrorCode[];
export const BOX_MODEL: 'local-coder';
export const MAX_PROMPT_TOKENS: number;
export const DOCKER_KEY_FILE: '/run/secrets/box_key';
