// The input check (docs/phase-2b.md §5.1, §5.2 step 3): ajv strict mode, one validator per tool compiled once at start.
// Every string also refuses hidden characters (as policy/proposals.js hasHiddenCharacters); tab and line feed are allowed.
// Messages name a path and a rule, never a value.
import Ajv from 'ajv';
import type { ErrorObject, SchemaValidateFunction, ValidateFunction } from 'ajv';
import { hasHiddenCharacters } from 'ottis/policy/proposals';
import { TOOL_DEFINITIONS } from './index.ts';
import type { ToolName } from './index.ts';

const HIDDEN_MESSAGE = 'must not hold hidden characters (control, format, private-use, variation selectors, fillers)';

const safeText: SchemaValidateFunction = (schema: unknown, data: unknown): boolean => {
  if (schema !== true || typeof data !== 'string' || !hasHiddenCharacters(data)) return true;
  safeText.errors = [{ keyword: 'safeText', message: HIDDEN_MESSAGE, params: {} }];
  return false;
};

/** One strict ajv for the tools service: no coercion, no defaults applied, no extra keys removed. */
export function toolsAjv(): Ajv {
  const ajv = new Ajv({ strict: true, allErrors: false, coerceTypes: false, useDefaults: false, removeAdditional: false, unicodeRegExp: true });
  ajv.addKeyword({ keyword: 'safeText', type: 'string', schemaType: 'boolean', errors: true, validate: safeText });
  return ajv;
}

/** A copy of a schema with safeText on every string node (the served schema is never changed). */
export function withSafeText(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withSafeText);
  if (schema === null || typeof schema !== 'object') return schema;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(schema)) out[k] = k === 'properties' ? Object.fromEntries(Object.entries(v as object).map(([p, s]) => [p, withSafeText(s)])) : withSafeText(v);
  if (out.type === 'string') out.safeText = true;
  return out;
}

/** ajv's first error as one short line: the path and the rule, never the value. */
export function errorLine(errors: ErrorObject[] | null | undefined): string {
  const e = errors?.[0];
  if (!e) return 'the input is invalid';
  const line = `${e.instancePath || '/'} ${e.message ?? 'is invalid'}`;
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

export type InputCheck = { ok: true } | { ok: false; message: string };

const ajv = toolsAjv();
const VALIDATORS = new Map<string, ValidateFunction>(TOOL_DEFINITIONS.map((t) => [t.name, ajv.compile(withSafeText(t.input_schema) as object)]));

/** Validates a tool's input before anything runs. Throws on a name that is not a tool (a caller bug). */
export function checkInput(name: ToolName, input: unknown): InputCheck {
  const validate = VALIDATORS.get(name);
  if (!validate) throw new TypeError('checkInput: not a tool');
  return validate(input) ? { ok: true } : { ok: false, message: errorLine(validate.errors) };
}
