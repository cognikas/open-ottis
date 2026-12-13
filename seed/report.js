// renderPlan(...) -> the seed plan as Markdown for the git-ignored data/seed-plan.local.md; the
// whole text goes through maskText last.
import { maskText } from './mask.js';
import { INSERT_ONLY, RUNTIME_FIELDS, SEED_OWNED, sameDoc } from './diff.js';

const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/(?<!\s)\s*\n\s*/g, ' ');
const short = (v, n = 160) => {
  const s = v === undefined ? '(absent)' : JSON.stringify(v);
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const title = (doc) => (typeof doc.name === 'string' ? ` — ${doc.name}` : doc.kind && doc.scope ? ` — ${doc.kind}: ${doc.scope}` : '');
const ids = (list) => list.map((id) => `\`${id}\``).join(', ');
const EMPTY = { new: [], changed: [], kept: [], unchanged: [], stale: [], owned: [] };

function checkLines(L, label, c) {
  if (!c) {
    L.push(`- ${label}: not run.`);
    return;
  }
  L.push(`- ${label}: ${c.ok ? 'ok' : '**failed**'}.`);
  L.push(`  - validateRuleset: ${c.ruleset.length ? `${c.ruleset.length} errors` : 'ok'}.`);
  for (const e of c.ruleset) L.push(`    - ${e}`);
  L.push(`  - buildDirectory: ${c.directory.ok ? 'ok' : `failed: ${c.directory.error}`}.`);
  L.push(`  - checkDirectory: ${c.problems.length ? `${c.problems.length} problems` : 'no problems'}.`);
  for (const p of c.problems) L.push(`    - ${p.kind} \`${p.id}\`: ${p.detail}`);
  L.push(`  - Loader (db/load-policy.js, including its locked-rule check): ${c.loader.ok ? `ok, ruleset version \`${c.loader.version.slice(0, 16)}…\`` : `failed: ${c.loader.error}`}.`);
}

/**
 * @param {{now: string, write?: object|null, refused?: string|null, sources: {label: string, sha: string}[],
 *   database: {ok: boolean, detail: string}, comparison: object|null, plan: {docs, warnings, provenance},
 *   validation: object[], checks: object, merged?: object|null, locked?: {expected, present}|null,
 *   spot: object|null, defaults: object[], blockers: string[]}} input
 * @returns {string}
 */
export function renderPlan(input) {
  const { now, sources, database, comparison, plan, validation, checks, merged, locked, spot, defaults, blockers } = input;
  const defaultsById = new Map(defaults.map((r) => [r._id, r]));
  const L = [];
  const total = Object.values(plan.docs).reduce((n, list) => n + list.length, 0);
  const blocking = plan.warnings.filter((w) => w.severity === 'blocking');
  const permanent = (plan.docs.grants ?? []).filter((g) => g.validUntil === null);
  const assumed = new Set(plan.warnings.filter((w) => w.code === 'grant-permanent-assumed').map((w) => w.id));

  L.push(`# Ottis seed plan (${input.write ? 'written' : input.refused ? 'write refused' : 'dry run'})`, '');
  L.push(`Generated ${now}. ${input.write ? 'Written to the database as listed below.' : 'Nothing was written.'} Carlos checks this plan; the lead then runs \`pnpm seed --write\`, which inserts new documents, updates only the fields the seed owns, and never deletes.`, '');
  L.push('Local, git-ignored file. Names appear here; numbers and WhatsApp ids show their last 4 digits only. Excluded people appear as `person:excluded-<n>` with masked ids, nothing else.', '');

  L.push('## Write', '');
  if (input.refused && input.refused.startsWith('version-missing')) {
    L.push(`\`--write\` was refused inside the transaction (${input.refused}): nothing was written. The policy version document is missing: run \`pnpm migrate\` (migration 0005), then the seed again.`, '');
  } else if (input.refused) {
    L.push(`\`--write\` was refused inside the transaction (${input.refused}): nothing was written. The database changed after it was read for this plan, so what follows may be out of date; run the seed again.`, '');
  } else if (input.write) {
    L.push(`Written: ${Object.entries(input.write.counts).map(([c, n]) => `${c} ${n}`).join(', ')}. loadPolicy: ${input.write.loaded.ok ? `ok, ruleset version \`${input.write.loaded.version.slice(0, 16)}…\`` : `failed: ${input.write.loaded.error}`}.`, '');
  } else if (blockers.length) {
    L.push(`\`--write\` refuses until these are cleared: ${blockers.map((b) => `\`${b}\``).join(', ')}.`, '');
  } else L.push('`--write` may run: no blocking warning, every check passes.', '');

  L.push('## Sources', '');
  for (const s of sources) L.push(`- ${s.label}: sha256 \`${s.sha.slice(0, 16)}…\``);
  L.push('');

  L.push('## Database', '');
  L.push(database.ok ? `Compared with ${database.detail}.` : `Not compared: ${database.detail}. Every document is listed as new.`, '');
  if (locked) L.push(`Locked default rules in the database: ${locked.present} of ${locked.expected}.`, '');

  L.push('## Summary', '');
  L.push('| Collection | Planned | New | Changed | Kept (insert-only, differs) | Unchanged | Stale | Owned by migrate |', '|---|---|---|---|---|---|---|---|');
  for (const [coll, list] of Object.entries(plan.docs)) {
    const r = comparison?.[coll] ?? { ...EMPTY, new: list };
    L.push(`| ${coll} | ${list.length} | ${r.new.length} | ${r.changed.length} | ${r.kept.length} | ${r.unchanged.length} | ${r.stale.length} | ${r.owned.length} |`);
  }
  L.push('');
  L.push(`Permanent grants (validUntil null): ${permanent.length} of ${(plan.docs.grants ?? []).length} (${permanent.length - permanent.filter((g) => assumed.has(g._id)).length} confirmed by the sources, ${permanent.filter((g) => assumed.has(g._id)).length} assumed).`, '');

  L.push(`## Blocking warnings (${blocking.length})`, '');
  if (blocking.length) {
    L.push('Each one blocks `--write` until it is resolved in `seed/manual.local.json` (or the sources).', '');
    L.push('| Code | Id | Detail |', '|---|---|---|');
    for (const w of blocking) L.push(`| ${cell(w.code)} | ${cell(w.id ?? '')} | ${cell(w.detail)} |`);
  } else L.push('None.');
  L.push('');

  L.push('## Checks', '');
  L.push(`- Schemas (validateDoc): ${total} documents, ${validation.length} invalid.`);
  for (const v of validation) L.push(`  - \`${v.id}\` (${v.collection}): ${v.errors.join('; ')}`);
  checkLines(L, `Planned state (the plan plus ${checks.lockedFromMigrate} locked rules from migrate)`, checks);
  checkLines(L, 'Merged state (the database after the writes)', merged ?? null);
  L.push('');

  L.push(`## Warnings (${plan.warnings.length})`, '');
  if (plan.warnings.length) {
    L.push('| Code | Severity | Id | Detail |', '|---|---|---|---|');
    for (const w of plan.warnings) L.push(`| ${cell(w.code)} | ${w.severity} | ${cell(w.id ?? '')} | ${cell(w.detail)} |`);
  } else L.push('None.');
  L.push('');

  L.push(`## Permanent grants (${permanent.length})`, '');
  if (permanent.length) {
    L.push('| Grant | Kind | Permanent because |', '|---|---|---|');
    for (const g of permanent) L.push(`| \`${g._id}\` | ${g.kind} | ${assumed.has(g._id) ? 'assumed: the sources give no end' : 'the sources say so'} |`);
  } else L.push('None.');
  L.push('');

  L.push('## Fields the seed owns', '');
  L.push('A stored document is only ever updated in these fields; runtime fields are set on insert and never overwritten; insert-only collections are never updated. A restrictive value already stored (excluded, doNotContact, noLeak, ask-first, watchOnly) is never relaxed.', '');
  L.push('| Collection | Seed-owned (updated) | Runtime (insert only) |', '|---|---|---|');
  for (const coll of Object.keys(SEED_OWNED)) {
    const owned = INSERT_ONLY.includes(coll) ? '(insert-only: none)' : SEED_OWNED[coll].join(', ');
    L.push(`| ${coll} | ${owned} | ${RUNTIME_FIELDS[coll].join(', ') || '(none)'} |`);
  }
  L.push('');

  L.push('## Decide spot checks', '');
  if (spot) {
    L.push(`Checked at ${spot.at} (the next local noon, so quiet hours do not hide a result). Verdict and rule only. ${spot.ok} of ${spot.total} as expected.`, '');
    L.push('| Check | Target | Expected | Verdict | Rule | OK |', '|---|---|---|---|---|---|');
    for (const r of spot.rows) L.push(`| ${cell(r.check)} | \`${cell(r.target)}\` | ${cell(r.expected)} | ${r.verdict} | \`${cell(r.ruleId)}\` | ${r.ok ? 'yes' : '**no**'} |`);
    L.push('');
    for (const s of spot.summary) L.push(`- ${s.check}: ${s.ok} of ${s.total} as expected.`);
  } else L.push('Not run (the planned state does not build).');
  L.push('');

  for (const [coll, list] of Object.entries(plan.docs)) {
    const r = comparison?.[coll] ?? { ...EMPTY, new: list };
    L.push(`## ${coll}`, '');
    const asDefault = [];
    if (r.new.length) {
      L.push(`### New (${r.new.length})`, '');
      for (const doc of r.new) {
        const def = defaultsById.get(doc._id);
        if (coll === 'rules' && def && sameDoc(def, doc)) {
          asDefault.push(doc._id);
          continue;
        }
        L.push(`#### \`${doc._id}\`${cell(title(doc))}`, '');
        if (coll === 'grants' && doc.validUntil === null) L.push(`Permanent (${assumed.has(doc._id) ? 'assumed' : 'per the sources'}).`, '');
        if (plan.provenance[doc._id]) L.push(`Source: ${plan.provenance[doc._id]}`, '');
        L.push('```json', JSON.stringify(doc, null, 2), '```', '');
      }
      if (asDefault.length) L.push(`Same as \`rules/defaults\` (${asDefault.length}): ${ids(asDefault)}`, '');
    }
    if (r.changed.length) {
      L.push(`### Changed (${r.changed.length}): owned fields updated`, '');
      for (const c of r.changed) {
        L.push(`#### \`${c.doc._id}\`${cell(title(c.doc))}`, '');
        for (const d of c.diff) L.push(`- \`${d.path}\`: ${short(d.before)} → ${short(d.after)}`);
        if (c.kept.length) L.push(`- kept as stored (more restrictive): ${c.kept.map((k) => `\`${k}\``).join(', ')}`);
        if (c.widening.length) L.push(`- **widens access** (blocks --write): ${c.widening.map((k) => `\`${k}\``).join(', ')}`);
        L.push('');
      }
    }
    if (r.kept.length) {
      L.push(`### Kept (${r.kept.length}): insert-only, differs from the plan, never overwritten`, '');
      for (const c of r.kept) {
        L.push(`#### \`${c.doc._id}\``, '');
        for (const d of c.diff) L.push(`- \`${d.path}\`: stored ${short(d.before)}; plan ${short(d.after)}`);
        L.push('');
      }
    }
    if (r.unchanged.length) L.push(`### Unchanged (${r.unchanged.length})`, '', ids(r.unchanged), '');
    if (r.stale.length) L.push(`### Stale (${r.stale.length}): in the database, not in the plan; never deleted`, '', ids(r.stale), '');
    if (r.owned.length) L.push(`### Owned by migrate (${r.owned.length}): locked rules, not written by the seed`, '', ids(r.owned), '');
  }
  return maskText(L.join('\n'));
}
