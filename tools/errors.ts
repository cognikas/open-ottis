// What the caller gets back (docs/phase-2b.md §5.7).
// A tool's result for the model is {is_error, content}; an error's content is {"error", "message", "use"?}:
// never a stack trace, an id that was not in the input, or another chat's data.
// A request that never reached a tool gets an HTTP status with the same {error, message} shape.
import type { ToolName } from './defs/index.ts';

/** The codes a tool may return to the model (5.7). */
export const TOOL_ERROR_CODES = Object.freeze([
  'invalid-input',
  'unknown-tool',
  'unknown-chat',
  'unknown-message',
  'recipient-not-allowed',
  'not-allowed',
  'no-leak',
  'not-english',
  'duplicate',
  'rate-limited',
  'cap-reached',
  'no-event',
  'unavailable',
] as const);
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export interface ToolErrorContent {
  error: ToolErrorCode;
  message: string;
  use?: ToolName;
}

export type ToolResult = { is_error: false; content: Record<string, unknown> } | { is_error: true; content: ToolErrorContent };

/** The fixed sentence for each code, when the step has nothing more exact to say. */
export const DEFAULT_MESSAGES: Readonly<Record<ToolErrorCode, string>> = Object.freeze({
  'invalid-input': 'The input does not match the tool; fix it and call again once.',
  'unknown-tool': 'There is no tool with that name.',
  'unknown-chat': 'That chat is not known under this event.',
  'unknown-message': 'That message is not known under this event.',
  'recipient-not-allowed': 'That recipient is not allowed under this event.',
  'not-allowed': 'The rules do not allow this.',
  'no-leak': 'This chat must not get that content.',
  'not-english': 'This text must be in English.',
  duplicate: 'The same text already went to this chat in the last 30 minutes.',
  'rate-limited': 'Too many calls of this kind; nothing was done.',
  'cap-reached': 'This event has used all its calls of this kind.',
  'no-event': 'There is no known, recent event for this call; nothing was done.',
  unavailable: 'The service cannot do this now; nothing was done.',
});

/** A tool error for the model: one sentence (cut at 300 characters), and `use` when given. */
export function toolError(code: ToolErrorCode, message: string = DEFAULT_MESSAGES[code], use?: ToolName): ToolResult {
  const one = message.length > 300 ? `${message.slice(0, 299)}…` : message;
  return { is_error: true, content: use ? { error: code, message: one, use } : { error: code, message: one } };
}

/** A successful tool result. */
export const toolOk = (content: Record<string, unknown>): ToolResult => ({ is_error: false, content });

/** Request-level failures (not the model's): their HTTP status and their one sentence. */
export const HTTP_ERRORS = Object.freeze({
  'bad-request': { status: 400, message: 'The request is not valid.' },
  unauthorized: { status: 401, message: 'A valid token is required.' },
  forbidden: { status: 403, message: 'This request is not allowed.' },
  'not-found': { status: 404, message: 'There is nothing here.' },
  'method-not-allowed': { status: 405, message: 'That method is not allowed here.' },
  'too-large': { status: 413, message: 'The body is too large.' },
  'uri-too-long': { status: 414, message: 'The address is too long.' },
  'unsupported-media-type': { status: 415, message: 'The body must be JSON.' },
  misdirected: { status: 421, message: 'This service does not answer to that host.' },
  'rate-limited': { status: 429, message: 'Too many requests with this token; try again later.' },
  unavailable: { status: 503, message: 'The service is unavailable; nothing was done.' },
} as const);
export type HttpErrorCode = keyof typeof HTTP_ERRORS;
