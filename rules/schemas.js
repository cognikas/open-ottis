// One ajv instance for the model schemas (model/*.schema.json); everything validates through it.
import Ajv2020 from 'ajv/dist/2020.js';
import common from '../model/common.schema.json' with { type: 'json' };
import chat from '../model/chat.schema.json' with { type: 'json' };
import person from '../model/person.schema.json' with { type: 'json' };
import session from '../model/session.schema.json' with { type: 'json' };
import route from '../model/route.schema.json' with { type: 'json' };
import rule from '../model/rule.schema.json' with { type: 'json' };
import grant from '../model/grant.schema.json' with { type: 'json' };
import relay from '../model/relay.schema.json' with { type: 'json' };
import settings from '../model/settings.schema.json' with { type: 'json' };
import request from '../model/request.schema.json' with { type: 'json' };
import decision from '../model/decision.schema.json' with { type: 'json' };

const ajv = new Ajv2020({ strict: true, allowUnionTypes: true, allErrors: false });
// ajv-formats is not a dependency: this only rejects impossible dates (month 13, day 32)
ajv.addFormat('date-time', { type: 'string', validate: (s) => !Number.isNaN(Date.parse(s)) });
for (const s of [common, chat, person, session, route, rule, grant, relay, settings, request, decision]) ajv.addSchema(s);

export const ENTITIES = Object.freeze(['chat', 'person', 'session', 'route', 'rule', 'grant', 'relay', 'settings', 'request', 'decision']);
export const ACTIONS = Object.freeze([...common.$defs.action.enum]);
export const PATH_RE = new RegExp(common.$defs.requestPath.pattern);
export const WA_ID_RE = new RegExp(common.$defs.waId.pattern);
export const ISO_RE = new RegExp(common.$defs.isoDateTime.pattern);

const validators = Object.fromEntries(ENTITIES.map((name) => [name, ajv.getSchema(`urn:ottis:model:${name}`)]));

function formatError(e) {
  const extra = e.params?.additionalProperty ? ` (${e.params.additionalProperty})` : '';
  return `${e.instancePath || '/'} ${e.message}${extra}`;
}

/** Validates one document against model/<entity>.schema.json; errors hold paths and messages, never values. */
export function validateDoc(entity, doc) {
  const validate = validators[entity];
  if (!validate) throw new TypeError(`validateDoc: unknown entity "${entity}"`);
  if (validate(doc)) return [];
  // the per-action branch in request.schema.json failing is not news, so it is left out
  const errors = validate.errors.filter((e) => !(e.keyword === 'not' && e.instancePath === '/action'));
  return [...new Set(errors.map(formatError))];
}
